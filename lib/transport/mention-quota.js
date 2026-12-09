/** 每群每天允许的 @全体成员 次数（平台硬限制） */
export const MENTION_ALL_PER_DAY = 1;
/** 账本最多跟踪多少个会话（超了先清非今天的条目，再丢最早的） */
const MAX_TRACKED = 512;
/** 自然日键（本地时区：平台按自然日重置，用户看的也是本地日历日） */
function dayKey(now) {
    const date = new Date(now);
    return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}
function scopeKey(scope, targetId) {
    return `${scope}:${targetId}`;
}
/** 每群每天 1 次的 @全体成员 账本（内存态：重启后重置，与平台的自然日额度对齐） */
export class MentionAllQuota {
    /** 会话 → 最近一次成功发送的自然日 */
    sent = new Map();
    /** 今天还能不能再 @全体成员 */
    allowed(scope, targetId, now = Date.now()) {
        return this.sent.get(scopeKey(scope, targetId)) !== dayKey(now);
    }
    /** 记录一次成功发送（失败不要调用：额度是「发出去了」才算用掉） */
    record(scope, targetId, now = Date.now()) {
        if (this.sent.size >= MAX_TRACKED)
            this.prune(now);
        this.sent.set(scopeKey(scope, targetId), dayKey(now));
    }
    /** 今天还剩几次（0 或 1，给报错文案用） */
    remaining(scope, targetId, now = Date.now()) {
        return this.allowed(scope, targetId, now) ? MENTION_ALL_PER_DAY : 0;
    }
    /** 清掉非今天的条目；仍超限时整表清空（宁可多一次失败请求，也不要无界增长） */
    prune(now) {
        const today = dayKey(now);
        for (const [key, day] of this.sent) {
            if (day !== today)
                this.sent.delete(key);
        }
        if (this.sent.size >= MAX_TRACKED)
            this.sent.clear();
    }
}
//# sourceMappingURL=mention-quota.js.map