/**
 * 价值打分器 — 判断「这条消息值不值得唤醒 AI 开口」
 *
 * 两级实现（要求 3）：
 *   1. **词法打分器**（永远可用，零依赖、微秒级）：按提问/求助/请求/寒暄/应答
 *      等句式特征给出 0~1 的「值得接话」概率。
 *   2. **KNN 样例投票**（可选增强）：bge-small-zh 本地嵌入 + 正/负样例近邻加权
 *      投票，弥补词法只认字面的短板（跨话题泛化）。
 *
 * 合并规则：KNN 结果**只做增强**（取两者较大值），并且 KNN 置信度低于阈值时
 * 一律不采用 —— 宁可多花 token 也别漏接消息。
 *
 * mention 语义（与「没被 @ 就扣分」相反）：
 *   - @ 了机器人 → 必回（分数拉满）；
 *   - @ 了别人   → 扣分（这轮对话的方向是别人，不该插嘴）；
 *   - 没被 @     → 不扣分（主动接话是常态）。
 */
import type { Logger } from '../types.ts';
import { createLocalEmbedder, type LocalEmbedder } from './local-embedder.ts';
import { loadValueSamples, type ValueSample } from './value-samples.ts';

/** 打分输入 */
export interface ScoreInput {
  /** 消息正文（可含 mention 标记，内部会剥） */
  text: string;
  /** 是否 @ 了机器人 */
  mentioned?: boolean;
  /** 是否 @ 了别人（不是机器人） */
  mentionedOthers?: boolean;
  /**
   * 是否处在「和同一个人的连续对话」中（无人插话、机器人刚回过他）。
   * 由调用方从对话状态判定后传入——打分器本身无状态，不能自己攒上下文。
   */
  followingUp?: boolean;
}

/** 一个近邻样例 */
export interface ScoreNeighbor {
  /** 样例文本（已剥 mention） */
  text: string;
  /** 样例标签：1 值得回应 / 0 不必回应 */
  y: 0 | 1;
  /** 与查询的余弦相似度 */
  similarity: number;
}

/** 打分结果 */
export interface ScoreResult {
  /** 0~1：值得机器人接话的概率 */
  score: number;
  /** score >= threshold */
  worth: boolean;
  /** 0~1：判断置信度（低置信 → 不拦截） */
  confidence: number;
  /** 最终分数来自哪一级 */
  source: 'lexical' | 'knn';
  /** 最近邻（解释用） */
  top: ScoreNeighbor[];
}

/** 打分器接口 */
export interface ValueScorer {
  /** 打分；不可用 → undefined（调用方按「未知」处理，不拦截） */
  score(input: ScoreInput): Promise<ScoreResult | undefined>;
  /** 后台预热（加载模型 + 预计算样例向量），不阻塞 */
  warmup(): void;
}

/** KNN 近邻数 */
const K = 5;
/** 相似度加权指数（把近邻的相似度差距拉开） */
const WEIGHT_POW = 8;
/** @ 了别人时的扣分（减法：门槛附近的高分要更保守） */
export const OTHER_MENTION_PENALTY = 0.25;
/**
 * 被叫到名字时的分数下限。
 *
 * 比真正的 `@机器人`（恒 1）弱一档：喊名字是「大概在跟我说话」，
 * 而 @ 是「确定是跟我说话」。下限而非加分，是为了不让它被
 * 词法负向特征（短应答、表情）抵消掉——被点名就是该接话。
 */
export const NAMED_FLOOR = 0.9;
/**
 * 连续对话里「追问句式」的加分。
 *
 * 只在同一人、无人打断的来回里生效（状态由 DialogTracker 提供）。
 *
 * 量级说明：省略主语的追问（「那这个呢」）本身没有任何词法正向特征，
 * 分只有基线 0.25，用小加分救不回来。这里取 0.6，使 0.25 + 0.6 = 0.85，
 * 越过常见的 0.8 门槛——「已经在跟你对话的人接着问一句」是强信号，
 * 晾着不回比多回一句更糟。但仍是**加分**而非必回：把阈值调高到 0.9 以上
 * 的用户，依然不会被打扰。
 */
export const FOLLOW_UP_BONUS = 0.6;

/**
 * 追问句式：承接词开头、语气词收尾、或省略主语的极短问句。
 *
 * 只用来判断「像在接着上一句说话」，不判断该不该回——该不该回由
 * followingUp（连续对话状态）+ 阈值共同决定。
 */
const FOLLOW_UP_PATTERNS: readonly RegExp[] = [
  /^(那|那么|还有|然后|所以|但是|可是|不过|而且|再说|接着|继续|另外)/,
  /(呢|吗|么)\s*[?？]?$/,
  /(然后呢|还有呢|那?呢|接着呢|怎么回事|怎么会|为什么呀|为什么啊|你说呢)/,
];

/** 正文是否像一句「追问」（已剥 mention） */
export function looksLikeFollowUp(raw: string): boolean {
  const body = stripMentions(raw).trim();
  if (body.length === 0) return false;
  for (const pattern of FOLLOW_UP_PATTERNS) {
    if (pattern.test(body)) return true;
  }
  // 省略主语的极短问句：「真的？」「为啥？」这类
  return body.length <= 8 && /[?？]\s*$/.test(body);
}
/** 词法基线：一句普通陈述不值得打断（分数从 0 起累加） */
const LEXICAL_BASE = 0.25;
/** 达到该信号量即视为高置信 */
const CONFIDENCE_FULL = 0.45;

// ── 词法特征 ──

/** 正向特征：提问 / 求助 / 请求 / 求助类信号 */
const POSITIVE_PATTERNS: ReadonlyArray<{ re: RegExp; weight: number; label: string }> = [
  { re: /[\s\S]{2,}[?？]\s*$/, weight: 0.28, label: 'question-mark' },
  { re: /(怎么|怎样|如何|为什么|为啥|咋|哪里|哪儿|哪个|哪些|什么|多少|几倍|能不能|可不可以|是否|有没有|行不行|好不好|可以吗|要不要|是不是|需不需要)/, weight: 0.3, label: 'question-word' },
  { re: /(帮我|帮忙|给我|替我|麻烦|请教|求助|辛苦|需要你|你来|求你|求个)/, weight: 0.3, label: 'request' },
  { re: /(翻译|总结|概括|解释|分析|生成|写一?个|写一?份|做一?个|改一?下|改一?份|查一?下|查查|看看|看一下|导出|统计|画一?张|画个|整理|列一?下|搜索|搜一?下|读一?下|听一?下)/, weight: 0.25, label: 'task-verb' },
  { re: /(在吗|在么|在不在|你好|您好|哈喽|hello|hi\b|hey\b)/i, weight: 0.3, label: 'greeting' },
  { re: /(报错|失败|异常|不生效|崩溃|卡住|出错|怎么办|解决不了|没反应|跑不起来)/, weight: 0.3, label: 'trouble' },
  { re: /(机器人|助手|小助手|智能体|chatbot)/i, weight: 0.15, label: 'bot-address' },
];

/** 负向特征：短应答 / 表情 / 群友互聊 */
const NEGATIVE_PATTERNS: ReadonlyArray<{ re: RegExp; weight: number; label: string }> = [
  { re: /^(哈+|呵+|嘿+|嗯+|哦+|啊+|好的|好吧|收到|了解|知道了|谢谢|多谢|thx|ty|ok|okay|666|顶|赞|支持|同意|嗯嗯|233+)$/i, weight: 0.6, label: 'ack' },
  { re: /^(早|早上好|早安|晚安|午安|晚上好|起床了|睡了|下班了|吃饭了吗?)$/, weight: 0.5, label: 'greeting-only' },
  { re: /^[\p{Extended_Pictographic}\p{Emoji_Presentation}\s]+$/u, weight: 0.6, label: 'emoji-only' },
  { re: /(哈哈哈|嘻嘻嘻|嘿嘿嘿|23333|笑死我了|草泥马)/, weight: 0.3, label: 'laughter' },
];

/**
 * 剥掉 mention 标记。
 *
 * 样例与查询**两侧同样处理**，否则「这条 @ 了她」会淹没语义
 * （实测「<@xx> 不知道」会因为满屏 @ 前缀被判为高度相似）。
 */
export function stripMentions(raw: string): string {
  return String(raw ?? '')
    .replace(/<@[!&]?\d+>/g, ' ')            // QQ 原生 <@!1234567890>
    .replace(/<@[0-9A-Za-z_-]{6,}>/g, ' ')   // openid 形式 <@49C7A1D4...>
    .replace(/@bot\b/gi, ' ')                // 样例/预设里手写的 @bot
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 正文里是否出现了机器人的某个叫法。
 *
 * 大小写不敏感（英文叫法如 "DS"），空名字忽略；中文昵称按子串匹配
 * 即可——这些叫法本来就是「出现在句子里就算叫我」的用法。
 *
 * @param text - 已剥 mention 的正文
 * @param names - 机器人的叫法清单
 */
export function containsBotName(text: string, names: readonly string[]): boolean {
  if (names.length === 0) return false;
  const body = text.toLowerCase();
  for (const name of names) {
    const needle = name.trim().toLowerCase();
    if (needle.length === 0) continue;
    if (body.includes(needle)) return true;
  }
  return false;
}

/** 词法打分的结果 */
export interface LexicalScore {
  /** 0~1：值得接话的概率 */
  score: number;
  /** 0~1：证据强度（命中特征越多越确定） */
  confidence: number;
  /** 命中的特征标签（解释用） */
  matched: string[];
}

/**
 * 纯词法打分（不依赖任何模型，恒可用）。
 *
 * @param text - 已剥 mention 的正文
 * @returns 分数、置信度与命中特征
 */
export function lexicalScore(text: string): LexicalScore {
  const body = stripMentions(text);
  const matched: string[] = [];
  if (body.length === 0) return { score: 0, confidence: 0, matched };

  let positive = 0;
  for (const pattern of POSITIVE_PATTERNS) {
    if (pattern.re.test(body)) {
      positive += pattern.weight;
      matched.push(pattern.label);
    }
  }

  let negative = 0;
  for (const pattern of NEGATIVE_PATTERNS) {
    if (pattern.re.test(body)) {
      negative += pattern.weight;
      matched.push(pattern.label);
    }
  }

  // 极短且无提问特征 → 更可能是随口一句
  if (body.length <= 2 && positive === 0) {
    negative += 0.35;
    matched.push('too-short');
  }

  const score = clamp(LEXICAL_BASE + positive - negative, 0, 1);
  const evidence = positive + negative;
  const confidence = clamp(evidence / CONFIDENCE_FULL, 0, 1);
  return { score, confidence, matched };
}

/** 打分器构造选项 */
export interface ValueScorerOptions {
  /** 判定阈值（score >= threshold 才值得接话） */
  threshold?: number;
  /** 最低置信度（低于该值不采用 KNN 结论） */
  minConfidence?: number;
  /** bge 模型目录（留空 → 默认目录） */
  modelDir?: string;
  /** 用户样例文件（留空 → 内置样例） */
  samplesFile?: string;
  /** 嵌入前截断长度 */
  maxEmbedChars?: number;
  /**
   * 机器人自己的叫法（如「小鲸鱼」「大肥鱼」）。
   * 群友不打 @ 只喊名字时，这条也算被点名 —— 见 NAMED_FLOOR。
   */
  botNames?: string[];
  /** 是否启用 KNN 增强 */
  enabled?: boolean;
  logger?: Logger;
}

const scorers = new Map<string, ValueScorer>();

/**
 * 创建（或复用）价值打分器。
 *
 * @param opts - 阈值 / 模型目录 / 样例文件等
 * @returns 打分器
 */
export function createValueScorer(opts: ValueScorerOptions = {}): ValueScorer {
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : 0.5;
  const minConfidence = typeof opts.minConfidence === 'number' ? opts.minConfidence : 0.5;
  const maxEmbedChars = typeof opts.maxEmbedChars === 'number' && opts.maxEmbedChars > 0
    ? opts.maxEmbedChars
    : 500;
  const enabled = opts.enabled !== false;
  const botNames = [...new Set((opts.botNames ?? []).map((n) => n.trim()).filter((n) => n.length > 0))];
  // 叫法进 cacheKey：只差叫法的两份配置不能复用同一个打分器
  const cacheKey = `${opts.modelDir ?? ''}|${opts.samplesFile ?? ''}|${threshold}|${minConfidence}|${maxEmbedChars}|${enabled}|${botNames.slice().sort().join(',')}`;
  const cached = scorers.get(cacheKey);
  if (cached) return cached;

  const logger = opts.logger;
  const embedder: LocalEmbedder | undefined = enabled
    ? createLocalEmbedder({ ...(opts.modelDir ? { modelDir: opts.modelDir } : {}), ...(logger ? { logger } : {}) })
    : undefined;

  let samples: ValueSample[] = [];
  let sampleTexts: string[] = [];
  let vectors: number[][] = [];
  let initing: Promise<boolean> | undefined;
  let inited = false;

  async function init(): Promise<boolean> {
    if (inited) return true;
    if (initing !== undefined) return initing;
    if (embedder === undefined) return false;

    initing = (async (): Promise<boolean> => {
      try {
        const loaded = loadValueSamples(opts.samplesFile);
        samples = loaded.samples;
        if (samples.length === 0) return false;
        // 样例侧同样剥 mention，保证与查询侧同分布
        sampleTexts = samples.map((s) => stripMentions(s.m) || s.m);
        const embedded = await embedder.embedPassages(sampleTexts);
        if (embedded === undefined || embedded.length !== samples.length) return false;
        vectors = embedded;
        inited = true;
        logger?.info(`im-qqbot: 价值打分样例就绪: ${samples.length} 条（来源=${loaded.source}）`);
        return true;
      } catch (err) {
        logger?.warn(`im-qqbot: 价值打分样例初始化失败: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      } finally {
        initing = undefined;
      }
    })();
    return initing;
  }

  /** KNN 近邻投票 */
  async function knnScore(text: string): Promise<{ score: number; confidence: number; top: ScoreNeighbor[] } | undefined> {
    if (embedder === undefined) return undefined;
    const body = stripMentions(text).slice(0, maxEmbedChars);
    if (body.length === 0) return undefined;
    if (!(await init())) return undefined;

    const query = await embedder.embedQuery(body);
    if (query === undefined) return undefined;

    const scored: ScoreNeighbor[] = samples.map((sample, index) => ({
      text: sampleTexts[index] ?? sample.m,
      y: sample.y,
      similarity: dot(query, vectors[index] ?? []),
    }));
    scored.sort((a, b) => b.similarity - a.similarity);

    const top = scored.slice(0, K);
    let positiveWeight = 0;
    let negativeWeight = 0;
    for (const neighbor of top) {
      const weight = Math.max(0, neighbor.similarity) ** WEIGHT_POW;
      if (neighbor.y === 1) positiveWeight += weight;
      else negativeWeight += weight;
    }
    const total = positiveWeight + negativeWeight;
    if (total <= 0) return undefined;

    return {
      score: positiveWeight / total,
      // 置信度 = 最近邻相似度：低说明「地图上没有这类样本」，判断不可靠
      confidence: Math.max(0, Math.min(1, top[0]?.similarity ?? 0)),
      top: top.slice(0, 3),
    };
  }

  const scorer: ValueScorer = {
    warmup: () => {
      void init();
    },
    async score(input: ScoreInput): Promise<ScoreResult | undefined> {
      const body = stripMentions(input.text);
      if (body.length === 0) return undefined;

      const lexical = lexicalScore(body);
      let score = lexical.score;
      let confidence = lexical.confidence;
      let source: 'lexical' | 'knn' = 'lexical';
      let top: ScoreNeighbor[] = [];

      const knn = await knnScore(body);
      if (knn !== undefined && knn.confidence >= minConfidence) {
        // KNN 只做增强：取较大值，绝不把词法判定过的「值得」拉低
        if (knn.score > score) {
          score = knn.score;
          source = 'knn';
        }
        confidence = Math.max(confidence, knn.confidence);
        top = knn.top;
      }

      // mention 语义修正
      if (input.mentionedOthers === true && input.mentioned !== true) {
        score -= OTHER_MENTION_PENALTY;
      }
      if (input.mentioned === true) {
        // @ 了机器人 → 必回
        score = 1;
      }

      // 不打 @、但直接喊了名字 → 视为被点名（弱于 @，但足以接话）
      if (input.mentioned !== true && containsBotName(body, botNames)) {
        score = Math.max(score, NAMED_FLOOR);
        confidence = Math.max(confidence, CONFIDENCE_FULL);
      }

      // 连续对话里的追问 → 加分（真 @ 已经是 1，不必再加）
      if (input.followingUp === true && input.mentioned !== true && looksLikeFollowUp(body)) {
        score += FOLLOW_UP_BONUS;
      }

      const finalScore = clamp(score, 0, 1);
      return {
        score: finalScore,
        worth: finalScore >= threshold,
        confidence,
        source,
        top,
      };
    },
  };

  scorers.set(cacheKey, scorer);
  return scorer;
}

/** 点积（向量已归一化 → 点积即余弦） */
function dot(a: number[], b: number[]): number {
  let sum = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    sum += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return sum;
}

/** 夹取到 [0, 1] */
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
