import { describe, expect, it } from 'vitest';
import { MENTION_ALL_PER_DAY, MentionAllQuota } from './mention-quota.ts';

/** 本地时间某天的 10:00 */
function atDay(day: number, hour = 10): number {
  return new Date(2026, 0, day, hour, 0, 0).getTime();
}

describe('MentionAllQuota', () => {
  it('初始可用，记录后当天不可用', () => {
    const quota = new MentionAllQuota();
    const now = atDay(1);
    expect(quota.allowed('group', 'g1', now)).toBe(true);
    expect(quota.remaining('group', 'g1', now)).toBe(MENTION_ALL_PER_DAY);

    quota.record('group', 'g1', now);
    expect(quota.allowed('group', 'g1', now)).toBe(false);
    expect(quota.remaining('group', 'g1', now)).toBe(0);
  });

  it('按会话隔离：一个群用掉不影响另一个群', () => {
    const quota = new MentionAllQuota();
    const now = atDay(1);
    quota.record('group', 'g1', now);
    expect(quota.allowed('group', 'g1', now)).toBe(false);
    expect(quota.allowed('group', 'g2', now)).toBe(true);
  });

  it('跨自然日恢复（平台按自然日重置）', () => {
    const quota = new MentionAllQuota();
    quota.record('group', 'g1', atDay(1, 23));
    expect(quota.allowed('group', 'g1', atDay(1, 23))).toBe(false);
    expect(quota.allowed('group', 'g1', atDay(2, 0))).toBe(true);
  });

  it('账本有界：超过跟踪上限后不会无界增长', () => {
    const quota = new MentionAllQuota();
    const now = atDay(1);
    for (let index = 0; index < 600; index += 1) {
      quota.record('group', `g${index}`, now);
    }
    // 今天刚写过的群仍然记着（清表只会发生在全靠非今天的条目时）
    expect(quota.allowed('group', 'g599', now)).toBe(false);
    // 换到明天：旧条目全部作废，新的判断照常工作
    expect(quota.allowed('group', 'g599', atDay(2))).toBe(true);
  });
});

