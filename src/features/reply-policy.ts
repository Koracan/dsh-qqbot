/**
 * 回复策略 — 回复粒度 + 会话累积缓冲 + 本地打分器
 *
 * 三档粒度（要求 3）：
 *   - mention：只回 @机器人的群消息（历史由 SDK 的 historyBuffer 提供）
 *   - all    ：回所有消息
 *   - scored ：回所有消息，但先过本地打分器；分数不够就不唤醒 agent，
 *              被跳过的消息留在累积缓冲里，下次真正唤醒 agent 时作为
 *              「自上次调用至今」的完整上下文注入。
 */
import type { ImQQBotConfig, ReplyMode } from '../config.ts';
import { resolveReplyMode } from '../config.ts';
import type { Logger } from '../types.ts';
import { ConversationBuffer } from './conversation-buffer.ts';
import { createValueScorer, type ValueScorer } from './value-scorer.ts';

/**
 * 机器人发言记录 —— 追问判定（回合状态）与「引用的是机器人」识别都依赖它。
 * 每个会话只保留最近若干条，避免无界增长。
 */
export class DialogTracker {
  private readonly replies = new Map<string, string[]>();
  /** 连续对话状态：上一个说话的人，以及机器人在那之后有没有回话 */
  private readonly continuity = new Map<string, { lastSpeakerId: string; botRepliedLast: boolean }>();
  private readonly limit: number;

  public constructor(limit = 20) {
    this.limit = limit > 0 ? limit : 20;
  }

  /** 记录一条已成功送达的机器人发言（空白内容忽略） */
  public noteBotReply(key: string, content: string): void {
    // 机器人说了话（哪怕只是发了个文件）→ 当前对话人进入「已回复」状态
    this.markBotReplied(key);
    const text = content.trim();
    if (text.length === 0) return;
    let list = this.replies.get(key);
    if (list === undefined) {
      list = [];
      this.replies.set(key, list);
    }
    list.push(text);
    while (list.length > this.limit) list.shift();
  }

  /** 最近一条机器人发言 */
  public lastBotReply(key: string): string | undefined {
    const list = this.replies.get(key);
    return list === undefined || list.length === 0 ? undefined : list[list.length - 1];
  }

  /** 最近的机器人发言（旧 → 新） */
  public recentBotReplies(key: string): string[] {
    return [...(this.replies.get(key) ?? [])];
  }

  /** 清空某会话的记录 */
  public clear(key: string): void {
    this.replies.delete(key);
    this.continuity.delete(key);
  }

  /**
   * 记录一条入站消息，返回「这一条是否延续与同一个人的来回」。
   *
   * 需要同时满足：上一条说话的真人就是这个人、机器人在那之后回过话、
   * 中间没有别的群友插话。只有这种连续对话里的追问才该加分——被打断之后
   * 的「为什么」可能是在问别人，凭句式无从分辨。
   */
  public observeIncoming(key: string, senderId: string): boolean {
    const previous = this.continuity.get(key);
    const continuing = previous !== undefined
      && previous.lastSpeakerId === senderId
      && previous.botRepliedLast;
    this.continuity.set(key, { lastSpeakerId: senderId, botRepliedLast: false });
    return continuing;
  }

  /** 机器人刚发过言：把「已回过当前对话人」置位 */
  private markBotReplied(key: string): void {
    const previous = this.continuity.get(key);
    // 还没人说过话就不算连续对话（避免机器人主动推送凭空开启一轮）
    if (previous === undefined) return;
    this.continuity.set(key, { ...previous, botRepliedLast: true });
  }
}

/** 回复策略 */
export interface ReplyPolicy {
  /** 生效的回复粒度 */
  mode: ReplyMode;
  /** 会话累积缓冲（all / scored 模式使用） */
  buffer: ConversationBuffer;
  /** 本地打分器（scored 模式使用；不可用时为 undefined → 退化为「全部回复」） */
  scorer?: ValueScorer;
  /** 机器人发言记录（追问判定 / 「引用的是机器人」识别） */
  dialog: DialogTracker;
}

/**
 * 依据配置创建回复策略。
 *
 * scored 模式下若打分器创建失败（模型/依赖缺失），scorer 为 undefined，
 * 此时策略退化为「全部回复」——宁可多花 token 也别漏接消息。
 */
export function createReplyPolicy(config: ImQQBotConfig, logger: Logger): ReplyPolicy {
  const mode = resolveReplyMode(config);
  const buffer = new ConversationBuffer();
  const dialog = new DialogTracker();

  if (mode !== 'scored') {
    return { mode, buffer, dialog };
  }

  if (!config.scorer.enabled) {
    logger.warn('im-qqbot: replyMode=scored 但 scorer.enabled=false —— 退化为「所有消息都回复」');
    return { mode, buffer, dialog };
  }

  const scorer = createValueScorer({
    threshold: config.scorer.threshold,
    minConfidence: config.scorer.minConfidence,
    botNames: config.scorer.botNames,
    ...(config.scorer.modelDir ? { modelDir: config.scorer.modelDir } : {}),
    ...(config.scorer.samplesFile ? { samplesFile: config.scorer.samplesFile } : {}),
    maxEmbedChars: config.scorer.maxEmbedChars,
    enabled: true,
    logger,
  });

  // 后台预热：加载模型 + 预计算样例向量，不阻塞首条消息
  scorer.warmup();

  return { mode, buffer, scorer, dialog };
}
