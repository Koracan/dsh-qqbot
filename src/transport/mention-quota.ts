/**
 * @全体成员 的本地额度账本
 *
 * 平台规则：群里 @全体成员 要求机器人是该群管理员，而且**每个群每天只能发 1 次**
 * （自然日）。超额请求会直接失败，而失败前那段推理、生成都白花了 —— 所以先记账：
 *   - 当天已经用过 → 本地就拒，给出「换个人 / 去掉 @」的可操作提示；
 *   - 发送成功才记账（失败不该扣额度，否则一次网络抖动就废掉当天的机会）。
 *
 * 与 transport/proactive-quota.ts 同一套思路，粒度是「群 + 自然日」。
 */
import type { ChatScope } from '../types.ts';

/** 每群每天允许的 @全体成员 次数（平台硬限制） */
export const MENTION_ALL_PER_DAY = 1;

/** 账本最多跟踪多少个会话（超了先清非今天的条目，再丢最早的） */
const MAX_TRACKED = 512;

/** 自然日键（本地时区：平台按自然日重置，用户看的也是本地日历日） */
function dayKey(now: number): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function scopeKey(scope: ChatScope, targetId: string): string {
  return `${scope}:${targetId}`;
}

/** 每群每天 1 次的 @全体成员 账本（内存态：重启后重置，与平台的自然日额度对齐） */
export class MentionAllQuota {
  /** 会话 → 最近一次成功发送的自然日 */
  private readonly sent = new Map<string, string>();

  /** 今天还能不能再 @全体成员 */
  public allowed(scope: ChatScope, targetId: string, now: number = Date.now()): boolean {
    return this.sent.get(scopeKey(scope, targetId)) !== dayKey(now);
  }

  /** 记录一次成功发送（失败不要调用：额度是「发出去了」才算用掉） */
  public record(scope: ChatScope, targetId: string, now: number = Date.now()): void {
    if (this.sent.size >= MAX_TRACKED) this.prune(now);
    this.sent.set(scopeKey(scope, targetId), dayKey(now));
  }

  /** 今天还剩几次（0 或 1，给报错文案用） */
  public remaining(scope: ChatScope, targetId: string, now: number = Date.now()): number {
    return this.allowed(scope, targetId, now) ? MENTION_ALL_PER_DAY : 0;
  }

  /** 清掉非今天的条目；仍超限时整表清空（宁可多一次失败请求，也不要无界增长） */
  private prune(now: number): void {
    const today = dayKey(now);
    for (const [key, day] of this.sent) {
      if (day !== today) this.sent.delete(key);
    }
    if (this.sent.size >= MAX_TRACKED) this.sent.clear();
  }
}

