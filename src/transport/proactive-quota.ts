/**
 * 主动消息额度记账 — QQ 开放平台规则
 *
 * 群聊/单聊的**主动消息**（不带 msg_id 的推送）限额是「**每月 4 条**」
 * （给同一个群/用户每月最多 4 条），超额后平台返回「主动消息失败, 无权限」。
 *
 * 这条额度极其稀缺，而「被动回复超窗 → 降级主动推送」这种兜底会**自动消耗**它。
 * 所以本地必须记账：
 *   - 用之前先看余额，没了就不发注定失败的请求；
 *   - 余额快见底时 warn 提示，避免用户莫名其妙收到「无权限」。
 *
 * 参考：QQ 开放平台《发送消息》文档（主动消息每月 4 条 / 被动消息 5 分钟窗口、
 * 每条消息最多回复 5 次）。
 */

/** 每月主动消息额度（条/群 or 条/用户） */
export const PROACTIVE_QUOTA_PER_MONTH = 4;

/** 记账条目：按「scope + 目标 + 月份」聚合 */
interface QuotaEntry {
  used: number;
  /** 记账的月份（YYYY-MM） */
  month: string;
}

/** 本月键 */
function currentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

/** 额度账本（进程内） */
export class ProactiveQuota {
  private readonly entries = new Map<string, QuotaEntry>();
  private readonly limit: number;

  public constructor(limit: number = PROACTIVE_QUOTA_PER_MONTH) {
    this.limit = limit > 0 ? limit : PROACTIVE_QUOTA_PER_MONTH;
  }

  /** 记账键（跨月自动归零） */
  private key(scope: string, targetId: string): string {
    return `${scope}:${targetId}`;
  }

  /** 本月已用条数 */
  public used(scope: string, targetId: string): number {
    const entry = this.entries.get(this.key(scope, targetId));
    if (entry === undefined || entry.month !== currentMonth()) return 0;
    return entry.used;
  }

  /** 本月剩余条数 */
  public remaining(scope: string, targetId: string): number {
    return Math.max(0, this.limit - this.used(scope, targetId));
  }

  /** 是否还允许主动推送 */
  public allowed(scope: string, targetId: string): boolean {
    return this.remaining(scope, targetId) > 0;
  }

  /** 记一次主动推送（仅在真的发出去了之后调用） */
  public record(scope: string, targetId: string): number {
    const key = this.key(scope, targetId);
    const month = currentMonth();
    const entry = this.entries.get(key);
    if (entry === undefined || entry.month !== month) {
      this.entries.set(key, { used: 1, month });
      return 1;
    }
    entry.used += 1;
    return entry.used;
  }
}
