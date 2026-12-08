/**
 * 出站回复目标解析与发送 — 被动回复三级兜底 + 平台拒绝后降级主动推送。
 *
 * 从 gateway 层抽离，保持 bootstrap 只做组装。三级兜底：
 *   1. 优先显式 target.msgId（且仍在被动回复窗口内）；
 *   2. 超频/过期后，用缓存里「最近一条未超频未过期」的 target；
 *   3. 全部候选都超频/过期，才降级为主动推送（proactive）。
 *
 * 平台侧还有一道兜底：被动回复被平台拒绝（最常见是「回复消息msg_id已过期」
 * ——agent 磨了 5 分钟才回话，原 msg_id 早已失效）时，自动改用主动推送重发一次。
 * 「想完了却说不出去」比多发一条更糟。
 */
import { QQBot, MsgType } from '@tencent-connect/qqbot-nodejs';
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { ReplyTarget, Logger } from '../types.ts';
import { getCachedReplyIds, PASSIVE_WINDOW_MS } from './msgid-cache.ts';
import type { CachedReplyId } from './msgid-cache.ts';
import type { ReplyLimiter } from './reply-limiter.ts';
import { ProactiveQuota, PROACTIVE_QUOTA_PER_MONTH } from './proactive-quota.ts';
import { classifySendError, modelFacingHint } from './send-failure.ts';
import { ProactiveQuota, PROACTIVE_QUOTA_PER_MONTH } from './proactive-quota.ts';
import { classifySendError, modelFacingHint } from './send-failure.ts';

/**
 * 显式 msgId 是否还在被动回复窗口内。
 *
 * 不知道到达时刻（at 缺失）时放行：本地无从判断，让平台拒绝 + 主动推送兜底
 * 比在本地猜一个过期结论更安全（猜错的后果是消息直接丢失）。
 */
function isPassiveIdUsable(target: ReplyTarget): boolean {
  if (target.msgId === undefined) return false;
  if (target.at === undefined) return true;
  const window = target.scope === 'group' ? PASSIVE_WINDOW_MS.group : PASSIVE_WINDOW_MS.c2c;
  return Date.now() - target.at < window;
}

/**
 * 解析被动回复目标。
 *
 * @param allowEvent 是否允许返回互动事件 eventId。markdown 发送支持 event_id
 *   （bot.send 的 extra），传 true；文件发送 SDK 暂不支持 event_id，传 false
 *   跳过 event 候选，降级为 msg 候选或主动推送。
 */
export function resolveReplyTarget(
  target: ReplyTarget,
  limiter: ReplyLimiter,
  allowEvent: boolean,
): ReplyTarget {
  const candidates: CachedReplyId[] = [];
  if (target.msgId !== undefined && isPassiveIdUsable(target)) {
    candidates.push({ kind: 'msg', id: target.msgId });
  }
  for (const c of getCachedReplyIds(target.scope, target.targetId)) {
    candidates.push(c);
  }

  for (const c of candidates) {
    if (c.kind === 'event' && !allowEvent) continue;
    if (limiter.checkLimit(c.id).allowed) {
      limiter.record(c.id);
      if (c.kind === 'event') {
        return { ...target, msgId: undefined, eventId: c.id };
      }
      return { ...target, msgId: c.id, eventId: undefined };
    }
  }

  return { ...target, msgId: undefined, eventId: undefined };
}

/** 错误摘要（用于日志与组合错误信息） */
function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 发送兜底：被动回复失败时改为主动推送重发一次。
 *
 * 被动回复（带 msg_id / event_id）可能因为平台窗口过期、被限频、或权限问题被拒；
 * 此时去掉 id 重发一次（主动推送），保证消息送达。
 * 两次都失败才抛错，并把两个原因都带上。
 *
 * @param send - 实际发送函数（收到已解析好的 target）
 * @param target - 已解析的回复目标
 * @param logger - 可选日志
 */
/**
 * 发送兜底：被动回复失败时改为主动推送重发一次。
 *
 * 被动回复（带 msg_id / event_id）可能因为平台窗口过期、被限频、或权限问题被拒；
 * 此时去掉 id 重发一次（主动推送），保证消息送达。
 * 两次都失败才抛错，并把两个原因都带上。
 *
 * ⚠️ 主动推送不是免费的：QQ 开放平台规定「给同一个群每月 4 条」，超额即失败。
 * 所以这里带**额度记账**：
 *   - 额度用尽 → 不发注定失败的请求，直接给出明确错误；
 *   - 发出去了 → 记一笔，并在快见底时 warn 提示。
 *
 * @param send - 实际发送函数（收到已解析好的 target）
 * @param target - 已解析的回复目标
 * @param logger - 可选日志
 * @param quota - 主动消息额度账本（可选；不传则不限制）
 */
export async function sendWithPassiveFallback<T>(
  send: (target: ReplyTarget) => Promise<T>,
  target: ReplyTarget,
  logger?: Logger,
  quota?: ProactiveQuota,
): Promise<T> {
  try {
    return await send(target);
  } catch (err) {
    // 本来就是主动推送，没有可降级的余地
    if (target.msgId === undefined && target.eventId === undefined) throw err;

    const failure = classifySendError(err);
    logger?.warn(
      `im-qqbot: 被动回复失败（${failure.summary}），降级为主动推送重发：${describeError(err)}`,
    );

    // 主动消息额度是每月 4 条/群的稀缺资源 —— 用完了就别再发注定失败的请求
    if (quota !== undefined && !quota.allowed(target.scope, target.targetId)) {
      const quotaFailure = classifySendError(new Error('主动消息失败, 无权限'));
      logger?.error(
        `im-qqbot: ${quotaFailure.summary} —— 本月给该会话的主动消息额度已用完，消息未送达`,
      );
      throw new Error(
        `消息未送达（${quotaFailure.summary}）：${quotaFailure.hint}｜${modelFacingHint(quotaFailure)}`,
        { cause: err },
      );
    }

    const proactive: ReplyTarget = { ...target, msgId: undefined, eventId: undefined };
    try {
      const result = await send(proactive);
      if (quota !== undefined) {
        const used = quota.record(target.scope, target.targetId);
        const remaining = quota.remaining(target.scope, target.targetId);
        logger?.warn(
          `im-qqbot: 已用主动消息额度 ${used}/${quota.remaining(target.scope, target.targetId) + used}`
          + `（本月上限 ${PROACTIVE_QUOTA_PER_MONTH} 条/群）`,
        );
        if (remaining <= 1) {
          logger?.warn(
            `im-qqbot: 主动消息额度即将用尽（剩 ${remaining} 条）—— 建议让 agent 在被动回复窗口（群 5 分钟）内回复`,
          );
        }
      }
      return result;
    } catch (retryErr) {
      const retryFailure = classifySendError(retryErr);
      logger?.error(
        `im-qqbot: 消息未送达（${retryFailure.summary}）：${describeError(retryErr)}`,
      );
      throw new Error(
        `消息未送达（${retryFailure.summary}）：${describeError(retryErr)}；`
        + `此前被动回复也失败：${describeError(err)}｜${modelFacingHint(retryFailure)}`,
        { cause: err },
      );
    }
  }
}

/**
 * 发送 markdown：区分 msg_id 与 event_id。
 * 带 eventId 时通过 bot.send 的 extra 填 event_id（SDK sendMarkdown 不支持）；
 * 否则走 sendMarkdown 填 msg_id。
 */
export function sendResolvedMarkdown(
  bot: QQBot,
  target: ReplyTarget,
  content: string,
  opts?: { keyboard?: InlineKeyboard },
  logger?: Logger,
  quota?: ProactiveQuota,
): Promise<unknown> {
  return sendWithPassiveFallback(
    (t) => (t.eventId
      ? bot.send({
        target: { scope: t.scope, targetId: t.targetId, msgId: undefined },
        msgType: MsgType.MARKDOWN,
        markdown: { content },
        keyboard: opts?.keyboard,
        extra: { event_id: t.eventId },
      })
      : bot.sendMarkdown(t, content, opts)),
    target,
    logger,
    quota,
  );
}
