import { describe, it, expect } from 'vitest';
import { ProactiveQuota, PROACTIVE_QUOTA_PER_MONTH } from './proactive-quota.ts';
import { classifySendError, modelFacingHint } from './send-failure.ts';

describe('ProactiveQuota', () => {
  it('初始没有用过的额度', () => {
    const quota = new ProactiveQuota();
    expect(quota.used('group', 'g1')).toBe(0);
    expect(quota.remaining('group', 'g1')).toBe(PROACTIVE_QUOTA_PER_MONTH);
    expect(quota.allowed('group', 'g1')).toBe(true);
  });

  it('用完后不再允许主动推送', () => {
    const quota = new ProactiveQuota(2);
    quota.record('group', 'g1');
    quota.record('group', 'g1');
    expect(quota.used('group', 'g1')).toBe(2);
    expect(quota.remaining('group', 'g1')).toBe(0);
    expect(quota.allowed('group', 'g1')).toBe(false);
  });

  it('不同会话各自计数', () => {
    const quota = new ProactiveQuota(4);
    quota.record('group', 'g1');
    expect(quota.used('group', 'g1')).toBe(1);
    expect(quota.used('group', 'g2')).toBe(0);
    expect(quota.used('c2c', 'g1')).toBe(0);
  });
});

describe('classifySendError', () => {
  it('识别「主动消息失败, 无权限」→ 额度用尽', () => {
    const failure = classifySendError(
      new Error('API Error [/v2/groups/xxx/messages]: 主动消息失败, 无权限'),
    );
    expect(failure.kind).toBe('proactive_quota');
    // 断言意图而非具体措辞：「本月/每月」都表达额度用尽
    expect(failure.hint).toContain('主动消息额度');
  });

  it('识别「回复消息msg_id已过期」→ 被动窗口过了', () => {
    const failure = classifySendError(
      new Error('API Error [/v2/groups/xxx/messages]: 回复消息msg_id已过期'),
    );
    expect(failure.kind).toBe('passive_expired');
  });

  it('识别频控（22009 / 超频）', () => {
    expect(classifySendError(new Error('msg limit exceed')).kind).toBe('rate_limited');
    expect(classifySendError(new Error('请求过于频繁，已被限流')).kind).toBe('rate_limited');
  });

  it('未知错误 → unknown', () => {
    expect(classifySendError(new Error('boom')).kind).toBe('unknown');
  });

  it('给模型的提示都带「不要再发送」的意思', () => {
    for (const kind of ['proactive_quota', 'passive_expired', 'rate_limited', 'unknown'] as const) {
      const failure = classifySendError(
        kind === 'proactive_quota' ? new Error('主动消息失败, 无权限')
          : kind === 'passive_expired' ? new Error('msg_id已过期')
            : kind === 'rate_limited' ? new Error('msg limit exceed')
              : new Error('boom'),
      );
      expect(modelFacingHint(failure)).toContain('不要再');
    }
  });
});
