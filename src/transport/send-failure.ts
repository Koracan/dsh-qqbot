/**
 * 发送失败分类 — 把 QQ 平台的拒绝翻译成「发生了什么 + 该怎么办」
 *
 * 背景：一次回复可能同时踩三个坑，且彼此独立：
 *   1. 被动回复窗口过了（群 5 分钟 / 单聊 60 分钟）→ msg_id 失效；
 *   2. 主动消息额度用尽（每月 4 条/群）→ 平台返回「主动消息失败, 无权限」；
 *   3. 频控（错误码 22009 msg limit exceed）。
 *
 * 分类的价值：
 *   - 给**运维**一条能照着做的建议（开权限？控条数？提频控？）；
 *   - 给**模型**一条短指令（别再重试了，重试只会烧 token）。
 */
import { ApiError } from '@tencent-connect/qqbot-nodejs';

/** 失败类型 */
export type SendFailureKind =
  /** 被动回复窗口已过（msg_id 失效） */
  | 'passive_expired'
  /** 主动消息额度用尽 / 无主动消息权限 */
  | 'proactive_quota'
  /** 平台频控 */
  | 'rate_limited'
  /** @ 目标无效（不在本群 / 无 @全体权限 / 标记格式被拒） */
  | 'mention_invalid'
  /** 其它 */
  | 'unknown';

/** 一次发送失败的结论 */
export interface SendFailure {
  kind: SendFailureKind;
  /** 面向人的一句话说明 */
  summary: string;
  /** 给运维的建议 */
  hint: string;
}

/** 提取错误文本（结构化 ApiError 优先用 bizMessage） */
function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    return `${err.bizMessage ?? ''} ${err.message} ${err.bizCode ?? ''}`;
  }
  if (err instanceof Error) return `${err.message}`;
  return String(err);
}

/** 判断是否是「主动消息」相关的失败 */
function mentionsProactive(text: string): boolean {
  return /主动消息|主动推送/.test(text);
}

/**
 * 判断是否是「@ 目标 / @ 权限」相关的失败。
 *
 * 平台文案没统一，这里只认明确的 @ 字样：at_user / qqbot-at / @用户 / @全体。
 * 不能宽到「无权限」——主动消息额度用尽也是「无权限」，那一类有单独的降级路径。
 */
function mentionsAtTarget(text: string): boolean {
  return /at_user|at-user|qqbot-at|@用户|@全体|提及/.test(text);
}

/**
 * 分类一次发送失败。
 *
 * @param err - 捕获到的错误
 * @returns 失败类型 + 说明 + 建议
 */
export function classifySendError(err: unknown): SendFailure {
  const text = errorText(err);

  // 频控：平台错误码 22009 / 文案含「超频」
  if (/22009/.test(text) || /msg limit exceed|超频|请求过于频繁/.test(text)) {
    return {
      kind: 'rate_limited',
      summary: '平台频控（消息发送超频）',
      hint: '刚发过消息，稍等几秒再发；连续多次发送容易触发。',
    };
  }

  // @ 目标无效：换人/去掉 @ 才有意义，重试同样的内容一定再失败
  if (mentionsAtTarget(text)) {
    return {
      kind: 'mention_invalid',
      summary: '@ 没能投递（被 @ 的人不在本群，或没有 @全体成员 的权限）',
      hint: '改成本群成员（qqbot_members 可查可用名单）、去掉 <at:all>（需群管理员且每天 1 次），'
        + '或直接去掉 @ 再发。原地重试不会成功。',
    };
  }

  // 主动消息额度用尽 / 无权限
  if (mentionsProactive(text) || /主动消息失败|无权限/.test(text)) {
    return {
      kind: 'proactive_quota',
      summary: '主动消息额度用尽或无权限（QQ 开放平台：给同一个群每月只有 4 条主动消息）',
      hint: '被动回复窗口（群 5 分钟）已过，而本月主动消息额度已用完 —— '
        + '本条消息无法送达。请让 agent 在用户消息后 5 分钟内回复，或把一轮的发送条数控制在 4 条以内'
        + '（每条用户消息的被动回复额度是 5 次，超过就只能走主动消息）。',
    };
  }

  // 被动回复窗口过期
  if (/已过期|expired/i.test(text)) {
    return {
      kind: 'passive_expired',
      summary: '被动回复窗口已过（群 5 分钟 / 单聊 60 分钟）',
      hint: '让 agent 尽快回复：拖过被动窗口就只能走主动消息额度（每月 4 条/群）。',
    };
  }

  return {
    kind: 'unknown',
    summary: '消息发送失败',
    hint: text.slice(0, 200),
  };
}

/**
 * 面向模型的失败提示：短、明确、禁止重试。
 *
 * 模型看到原始 API 错误往往会再试几次 —— 而重试只会烧 token，
 * 且在额度用尽时注定失败。
 */
export function modelFacingHint(failure: SendFailure): string {
  switch (failure.kind) {
    case 'mention_invalid':
      return '消息未送达（@ 目标无效）。不要原样重试：换成本群成员、去掉 @全体，或去掉 @ 后再发一次。';
    case 'proactive_quota':
      return '消息未送达（被动回复窗口已过，且本月主动消息额度已用完）。不要再尝试发送，直接结束本轮处理。';
    case 'passive_expired':
      return '消息未送达（QQ 被动回复窗口已过）。不要再尝试发送，直接结束本轮处理。';
    case 'rate_limited':
      return '消息未送达（平台频控）。等待几秒后最多再试一次，不要再连续重试。';
    default:
      return '消息未送达。不要再尝试发送，直接结束本轮处理。';
  }
}
