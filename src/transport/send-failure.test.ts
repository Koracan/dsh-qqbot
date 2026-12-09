import { describe, expect, it } from 'vitest';
import { classifySendError, modelFacingHint } from './send-failure.ts';

describe('classifySendError — @ 相关失败', () => {
  it('@ 目标无效单独分类，不再被「无权限」吞成主动消息额度问题', () => {
    const failure = classifySendError(new Error('request failed: at_user invalid'));
    expect(failure.kind).toBe('mention_invalid');
    expect(failure.summary).toContain('@');
  });

  it('@全体成员 权限不足也归到 @ 目标无效', () => {
    expect(classifySendError(new Error('无权限 @全体成员')).kind).toBe('mention_invalid');
  });

  it('模型提示：不要原样重试', () => {
    const hint = modelFacingHint(classifySendError(new Error('qqbot-at-user id 非法')));
    expect(hint).toContain('不要原样重试');
  });

  it('回归：主动消息额度用尽仍然分类为 proactive_quota（不能误判成 @ 问题）', () => {
    const failure = classifySendError(new Error('主动消息失败, 无权限'));
    expect(failure.kind).toBe('proactive_quota');
  });

  it('回归：频控优先级最高', () => {
    expect(classifySendError(new Error('22009 msg limit exceed')).kind).toBe('rate_limited');
  });
});

