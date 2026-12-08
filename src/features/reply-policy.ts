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

/** 回复策略 */
export interface ReplyPolicy {
  /** 生效的回复粒度 */
  mode: ReplyMode;
  /** 会话累积缓冲（all / scored 模式使用） */
  buffer: ConversationBuffer;
  /** 本地打分器（scored 模式使用；不可用时为 undefined → 退化为「全部回复」） */
  scorer?: ValueScorer;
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

  if (mode !== 'scored') {
    return { mode, buffer };
  }

  if (!config.scorer.enabled) {
    logger.warn('im-qqbot: replyMode=scored 但 scorer.enabled=false —— 退化为「所有消息都回复」');
    return { mode, buffer };
  }

  const scorer = createValueScorer({
    threshold: config.scorer.threshold,
    minConfidence: config.scorer.minConfidence,
    ...(config.scorer.modelDir ? { modelDir: config.scorer.modelDir } : {}),
    ...(config.scorer.samplesFile ? { samplesFile: config.scorer.samplesFile } : {}),
    maxEmbedChars: config.scorer.maxEmbedChars,
    enabled: true,
    logger,
  });

  // 后台预热：加载模型 + 预计算样例向量，不阻塞首条消息
  scorer.warmup();

  return { mode, buffer, scorer };
}
