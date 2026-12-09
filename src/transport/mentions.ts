/**
 * QQ @ 提及 — 出站渲染 / 流式剥离 / 入站解析
 *
 * 平台契约（官方「文本交互」文档 api-v2/server-inter/message/trans/text-chain）：
 *   - @用户：`<qqbot-at-user id="member_openid" />`；群聊里只对 markdown 消息生效
 *     （本插件所有文本都走 sendMarkdown，天然满足）；
 *   - @全体成员：`<qqbot-at-everyone />`；群里要求机器人是该群管理员，且每群每天
 *     只允许发 1 次（自然日）；
 *   - 旧协议 `<@userid>` / `<@!userid>` 官方标注「即将弃用」，客户端实测会把它当普通
 *     文本原样显示 —— 所以这里把旧标记一律当噪声：入站换成可读文本，出站拒收。
 *
 * 分工（关键设计）：
 *   - 模型**不接触 openid**。它在 qqbot_send_message 的正文里写占位符
 *     `<at:sender>` / `<at:all>` / `<at:张三>` / `<at:1A2B3C4D>`；能力服务把占位符解析成
 *     ResolvedMention（名字 → 本群 member_openid 的换算在 features/member-directory.ts），
 *     再由本模块就地渲染成平台标记。32 位 openid 既不进上下文，也不会被模型抄错。
 *   - id 语义按场景不同：群聊必须用该群的 member_openid，私聊用 user_openid，两者不
 *     通用；拿错场景的 id 平台不会报错，只是 @ 不出来。
 *
 * 本文件只做纯文本变换，不碰 ctx / 网络，便于单测。
 */
import { shortSenderId } from './sender.ts';

/** @全体成员 在正文里的可读写法 */
export const MENTION_ALL_LABEL = '@全体成员';

/** 解析完成的 mention：用户（openid 已换算成本场景可用的 id）或全体成员 */
export type ResolvedMention =
  | { kind: 'user'; openid: string; label: string }
  | { kind: 'all' };

/** 入站 @ 的统一结构（平台 mentions[] 条目归一化后的形状） */
export interface InboundMention {
  /** 群聊是 member_openid，私聊/文字子频道是 user_openid；@全体 条目没有 id */
  openid?: string;
  /** 展示名：群内昵称 > 昵称 > 用户名 */
  name?: string;
  /** 群内角色（member / admin / owner） */
  role?: string;
  isBot?: boolean;
  /** @全体成员；与 openid 互斥 */
  all?: boolean;
}

/** 名字最长保留长度：这段文本会进上下文与候选清单，过长的只能是脏数据 */
const MAX_NAME_CHARS = 100;

/** 占位符正文的长度上限（够放名字或 32 位 openid 加冗余） */
const MAX_REF_CHARS = 64;

/** 合法 openid 的形状：QQ openid 是十六进制串，但不排除平台改格式，放宽到 URL 安全字符 */
const OPENID_SHAPE = /^[0-9A-Za-z_-]{1,128}$/;

/** 正文占位符：<at:sender> / <at:all> / <at:张三> / <at:1A2B3C4D> */
function tokenPattern(): RegExp {
  return new RegExp(`<at:([^<>\n]{1,${MAX_REF_CHARS}})>`, 'gi');
}

/** 平台标记（新格式）；用显式字符类代替 \b，免得字符串里的 \b 变成退格符 */
const REAL_TAG_SOURCE = '<qqbot-at-(?:user|everyone)(?![a-zA-Z0-9_-])[^>]*>';

/** 旧协议标记 <@id> / <@!id> / <@all> */
const LEGACY_TAG_SOURCE = '<@!?[0-9A-Za-z_-]{1,128}>';

/** 正文里是否可能含任何 @ 标记（快速短路，避免每行都跑正则） */
const MARKUP_HINT = /<qqbot-at-|<at:|<@[!0-9A-Za-z_-]/i;

function hasMentionMarkup(text: string): boolean {
  return MARKUP_HINT.test(text);
}

/** 非字符串 / 空白 / 超长 → undefined；否则返回压过空白的截断文本 */
function cleanText(value: unknown, max = MAX_NAME_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  if (text.length === 0) return undefined;
  return text.length > max ? text.slice(0, max) : text;
}

/** openid 是否可直接拼进平台标记（防注入：引号 / 尖括号 / 空白一律拒绝） */
export function isMentionableId(value: string): boolean {
  return OPENID_SHAPE.test(value);
}

/**
 * 把解析好的 mention 渲染成平台标记。
 *
 * openid 非法时抛错而不是静默降级：这类错误只能在解析环节被看见，否则用户在群里
 * 会看到一串裸标签，而日志里什么都没有。
 */
export function renderMention(mention: ResolvedMention): string {
  if (mention.kind === 'all') return '<qqbot-at-everyone />';
  if (!isMentionableId(mention.openid)) {
    throw new Error(`@ 目标 openid 非法（只允许字母/数字/下划线/连字符）：${mention.openid.slice(0, 32)}`);
  }
  return `<qqbot-at-user id="${mention.openid}" />`;
}

/** 正文里出现过的占位符引用（去重、保序；空占位符忽略） */
export function extractMentionRefs(text: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(tokenPattern())) {
    const ref = cleanText(match[1], MAX_REF_CHARS);
    if (ref === undefined) continue;
    const key = ref.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  return refs;
}

/**
 * 就地把正文里的 `<at:...>` 渲染成平台标记。
 *
 * @param resolve - 引用 → 解析结果；解析不出来（未知成员 / 重名）时**抛错**，
 *   由调用方翻译成面向模型的纠错提示（报错里带上候选名字，模型能自己改）。
 */
export function renderMentions(text: string, resolve: (ref: string) => ResolvedMention): string {
  // 占位符大小写不敏感（`<AT:sender>` 也认），短路判断必须跟着用 /i，否则会漏渲染
  if (!/<at:/i.test(text)) return text;
  return text.replace(tokenPattern(), (_token, ref: string) => renderMention(resolve(ref.trim())));
}

/**
 * 出站前清洗：把模型手写的裸标记（旧协议 / 平台标记）剥掉并报告。
 *
 * 模型偶尔会从网上学到 `<@openid>` 或直接照抄 `<qqbot-at-user id=... />`。这两种都不该
 * 出现在正文里：旧协议会被原样显示，手写的 id 大概率是错的（跨群不通用）。调用方据
 * `rejected` 非空给一次可纠正的报错，而不是发出去。
 *
 * @returns text 已剥掉裸标记；rejected 是被剥掉的原始片段（供报错引用）
 */
export function normalizeOutboundText(text: string): { text: string; rejected: string[] } {
  if (!hasMentionMarkup(text)) return { text, rejected: [] };
  const rejected: string[] = [];
  const stripped = text
    .replace(new RegExp(REAL_TAG_SOURCE, 'gi'), (tag) => { rejected.push(tag.trim()); return ''; })
    .replace(new RegExp(LEGACY_TAG_SOURCE, 'g'), (tag) => { rejected.push(tag); return ''; });
  return { text: rejected.length === 0 ? text : stripped, rejected };
}

/**
 * 剥掉正文里的全部 @ 标记（含未解析的占位符）。
 *
 * 用于「不能出现标记」的通道：流式 update 的中间态（半截标签会被用户看见）、以及
 * 媒体消息（msg_type=7 不解析文本链，标签会裸漏）。
 *
 * 只在真的含标记的行上做空白收敛（含行首空白），没有标记的行一字不动 —— 否则代码块
 * 的缩进会被一起吃掉。
 */
export function stripMentionTags(text: string): string {
  if (!hasMentionMarkup(text)) return text;
  return text.split('\n').map(stripLine).join('\n');
}

/** 单行剥离：没有标记的行原样返回（保住代码块缩进） */
function stripLine(line: string): string {
  if (!hasMentionMarkup(line)) return line;
  return line
    .replace(new RegExp(REAL_TAG_SOURCE, 'gi'), '')
    .replace(new RegExp(LEGACY_TAG_SOURCE, 'g'), '')
    .replace(tokenPattern(), '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[ \t]+/, '')
    .replace(/[ \t]+$/, '');
}

/**
 * 平台 `mentions[]` → 统一结构。
 *
 * 平台字段：member_openid（群）/ user_openid（私聊）/ id（通用），名字可能落在
 * member_nickname / nickname / username 三处，is_you 表示「@ 的是机器人自己」。
 * 结构不对 / 没有 id 又没标 @全体 的条目直接丢掉 —— 目录里塞半条记录比不存更糟。
 */
export function normalizeInboundMentions(raw: unknown): InboundMention[] {
  if (!Array.isArray(raw)) return [];
  const mentions: InboundMention[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const data = entry as Record<string, unknown>;
    // 机器人自己不进目录：模型不需要 @ 自己，也不该把自己当群友
    if (data.is_you === true) continue;
    if (data.scope === 'all') {
      mentions.push({ all: true });
      continue;
    }
    const openid = cleanText(data.member_openid, 128)
      ?? cleanText(data.user_openid, 128)
      ?? cleanText(data.id, 128);
    if (openid === undefined) continue;
    const name = cleanText(data.member_nickname) ?? cleanText(data.nickname) ?? cleanText(data.username);
    const role = cleanText(data.member_role, 16);
    mentions.push({
      openid,
      ...(name !== undefined ? { name } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(data.bot === true ? { isBot: true } : {}),
    });
  }
  return mentions;
}

/**
 * 平台 mentions[] 里「@ 的是机器人自己」的 id 清单（group/c2c 的 id 字段都收）。
 *
 * 用途：入站正文改写时把这些标记原样保留（见 parseInboundMentions 的 keepIds）。
 */
export function selfMentionIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const data = entry as Record<string, unknown>;
    if (data.is_you !== true) continue;
    for (const key of ['member_openid', 'user_openid', 'id'] as const) {
      const value = cleanText(data[key], 128);
      if (value !== undefined) ids.push(value);
    }
  }
  return [...new Set(ids)];
}

/**
 * 入站正文里的 @ 标记 → 可读文本。
 *
 * 全量模式（GROUP_MESSAGE_CREATE）下，正文里的 @ 会被平台替换成
 * `<@member_openid>`、@全体 替换成 `<@all>`；mention 模式（GROUP_AT_MESSAGE_CREATE）
 * 已由平台去掉 @机器人 的前缀，但 @别人 仍以同样形态留在正文里。原样进上下文会让
 * 模型看到一串裸 id，所以这里换成 `@昵称`；顺便把「被 @ 的人」回传，供成员目录登记。
 *
 * @param options.keepIds - 原样保留的 id（机器人自己）。@ 门控可能靠正文标记判断
 *   「有没有 @ 我」，在门控之前把标记换掉会让机器人漏答；这些标记留给下游清洗器。
 */
export function parseInboundMentions(
  content: string,
  mentions: readonly InboundMention[] = [],
  options: { keepIds?: readonly string[] } = {},
): { text: string; ats: InboundMention[] } {
  const ats: InboundMention[] = [];
  if (!hasMentionMarkup(content)) return { text: content, ats };

  const keep = new Set(
    (options.keepIds ?? []).map((id) => id.trim().toLowerCase()).filter((id) => id.length > 0),
  );

  const byId = new Map<string, InboundMention>();
  for (const mention of mentions) {
    if (mention.openid === undefined) continue;
    byId.set(mention.openid.toLowerCase(), mention);
  }
  const seen = new Set<string>();
  const remember = (mention: InboundMention): void => {
    const key = mention.openid?.toLowerCase();
    if (key !== undefined) {
      if (seen.has(key)) return;
      seen.add(key);
    }
    ats.push(mention);
  };

  const renderTag = (tag: string, id: string): string => {
    // 机器人自己的 @：原样留着，别动 @ 门控的判据
    if (keep.has(id.toLowerCase())) return tag;
    if (id.toLowerCase() === 'all') {
      remember({ all: true });
      return MENTION_ALL_LABEL;
    }
    const known = byId.get(id.toLowerCase());
    if (known !== undefined) {
      remember(known);
      return `@${known.name ?? shortSenderId(id)}`;
    }
    // 目录里没有这个人：至少把 openid 记下来（名字等他自己说话时补）
    remember({ openid: id });
    return `@${shortSenderId(id)}`;
  };

  const text = content.split('\n').map((line) => {
    if (!hasMentionMarkup(line)) return line;
    const replaced = line
      .replace(new RegExp(LEGACY_TAG_SOURCE, 'g'), (tag) => renderTag(tag, tag.slice(2, -1).replace(/^!/, '')))
      .replace(new RegExp(REAL_TAG_SOURCE, 'gi'), (tag) => {
        const id = /id\s*=\s*"([^"]*)"/i.exec(tag)?.[1];
        return id === undefined || id.trim().length === 0 ? '' : renderTag(tag, id.trim());
      });
    return replaced.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/, '');
  }).join('\n');

  return { text, ats };
}
