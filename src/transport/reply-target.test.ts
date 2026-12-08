import { describe, it, expect, vi } from 'vitest';
import type { QQBot } from '@tencent-connect/qqbot-nodejs';
import { ReplyLimiter } from './reply-limiter.ts';
import { cacheMsgId, cacheEventId } from './msgid-cache.ts';
import { resolveReplyTarget, sendResolvedMarkdown, sendWithPassiveFallback } from './reply-target.ts';
import { ProactiveQuota } from './proactive-quota.ts';
import type { ReplyTarget } from '../types.ts';

function makeTarget(msgId?: string, targetId = 'peer-1', at?: number): ReplyTarget {
  return { scope: 'c2c', targetId, msgId, ...(at !== undefined ? { at } : {}) };
}

const MIN = 60_000;

describe('resolveReplyTarget', () => {
  it('prefers explicit target.msgId', () => {
    const limiter = new ReplyLimiter({ limit: 4 });
    const result = resolveReplyTarget(makeTarget('m1'), limiter, true);
    expect(result.msgId).toBe('m1');
    expect(result.eventId).toBeUndefined();
  });

  it('falls back to cached msgId after target.msgId is exhausted', () => {
    const limiter = new ReplyLimiter({ limit: 1 });
    cacheMsgId('c2c', 'peer-2', 'cached-1');
    limiter.record('m-exhausted');
    const result = resolveReplyTarget(makeTarget('m-exhausted', 'peer-2'), limiter, true);
    expect(result.msgId).toBe('cached-1');
  });

  it('skips event candidates when allowEvent is false', () => {
    const limiter = new ReplyLimiter({ limit: 4 });
    cacheEventId('c2c', 'peer-3', 'evt-1');
    const result = resolveReplyTarget(makeTarget(undefined, 'peer-3'), limiter, false);
    expect(result.eventId).toBeUndefined();
    expect(result.msgId).toBeUndefined();
  });

  it('returns eventId when allowEvent is true', () => {
    const limiter = new ReplyLimiter({ limit: 4 });
    cacheEventId('c2c', 'peer-4', 'evt-2');
    const result = resolveReplyTarget(makeTarget(undefined, 'peer-4'), limiter, true);
    expect(result.eventId).toBe('INTERACTION_CREATE:evt-2');
    expect(result.msgId).toBeUndefined();
  });

  it('超窗的群 msgId 不再用于被动回复（平台会拒「msg_id已过期」）', () => {
    const limiter = new ReplyLimiter({ limit: 4 });
    const stale: ReplyTarget = {
      scope: 'group',
      targetId: 'group-stale',
      msgId: 'm-stale',
      at: Date.now() - 6 * MIN, // 超过群 5 分钟窗口
    };
    const result = resolveReplyTarget(stale, limiter, true);
    expect(result.msgId).toBeUndefined();
    expect(result.eventId).toBeUndefined();
  });

  it('窗口内的群 msgId 仍可用于被动回复', () => {
    const limiter = new ReplyLimiter({ limit: 4 });
    const fresh: ReplyTarget = {
      scope: 'group',
      targetId: 'group-fresh',
      msgId: 'm-fresh',
      at: Date.now() - 1 * MIN,
    };
    expect(resolveReplyTarget(fresh, limiter, true).msgId).toBe('m-fresh');
  });

  it('不知道年龄（at 缺失）时放行，交给平台拒绝 + 主动推送兜底', () => {
    const limiter = new ReplyLimiter({ limit: 4 });
    const result = resolveReplyTarget(makeTarget('m-unknown'), limiter, true);
    expect(result.msgId).toBe('m-unknown');
  });
});

describe('sendResolvedMarkdown', () => {
  it('fills event_id via bot.send when target has eventId', async () => {
    const bot = {
      send: vi.fn(async () => ({})),
      sendMarkdown: vi.fn(async () => ({})),
    } as unknown as QQBot;
    const target: ReplyTarget = { scope: 'c2c', targetId: 'p', eventId: 'INTERACTION_CREATE:evt' };
    await sendResolvedMarkdown(bot, target, 'hello');
    expect(bot.send).toHaveBeenCalledWith(expect.objectContaining({
      extra: { event_id: 'INTERACTION_CREATE:evt' },
    }));
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('uses sendMarkdown for msgId targets', async () => {
    const bot = {
      send: vi.fn(async () => ({})),
      sendMarkdown: vi.fn(async () => ({})),
    } as unknown as QQBot;
    const target: ReplyTarget = { scope: 'c2c', targetId: 'p', msgId: 'm1' };
    await sendResolvedMarkdown(bot, target, 'hello');
    expect(bot.sendMarkdown).toHaveBeenCalledWith(target, 'hello', undefined);
    expect(bot.send).not.toHaveBeenCalled();
  });

  it('被动回复被平台拒绝时，自动降级为主动推送重发', async () => {
    const bot = {
      send: vi.fn(async () => ({})),
      // 平台只在带 msg_id（被动回复）时报「已过期」；去掉 id 即主动推送
      sendMarkdown: vi.fn(async (target: ReplyTarget) => {
        if (target.msgId !== undefined) throw new Error('回复消息msg_id已过期');
        return {};
      }),
    } as unknown as QQBot;
    const target: ReplyTarget = { scope: 'group', targetId: 'g', msgId: 'm-old' };

    await sendResolvedMarkdown(bot, target, 'hello');

    expect(bot.sendMarkdown).toHaveBeenCalledTimes(2);
    // 第一次带 msg_id（被动），第二次不带（主动推送）
    const first = bot.sendMarkdown.mock.calls[0]?.[0] as ReplyTarget;
    const second = bot.sendMarkdown.mock.calls[1]?.[0] as ReplyTarget;
    expect(first.msgId).toBe('m-old');
    expect(second.msgId).toBeUndefined();
  });
});

describe('sendWithPassiveFallback', () => {
  it('本来就是主动推送时，失败直接抛出（没有可降级的余地）', async () => {
    const send = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(
      sendWithPassiveFallback(send, { scope: 'group', targetId: 'g' }),
    ).rejects.toThrow('boom');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('被动失败后重发一次主动推送', async () => {
    const seen: Array<string | undefined> = [];
    const send = vi.fn(async (target: ReplyTarget) => {
      seen.push(target.msgId);
      if (target.msgId !== undefined) throw new Error('回复消息msg_id已过期');
      return { ok: true };
    });
    const result = await sendWithPassiveFallback(send, { scope: 'group', targetId: 'g', msgId: 'm1' });
    expect(result).toEqual({ ok: true });
    expect(seen).toEqual(['m1', undefined]);
  });

  it('两次都失败时抛出带两个原因的错误', async () => {
    const send = vi.fn(async (target: ReplyTarget) => {
      throw new Error(target.msgId !== undefined ? '被动失败' : '主动失败');
    });
    const error = await sendWithPassiveFallback(
      send,
      { scope: 'group', targetId: 'g', msgId: 'm1' },
    ).catch((err: unknown) => err as Error);
    expect(error.message).toContain('被动失败');
    expect(error.message).toContain('主动失败');
    // 给模型的提示要明确「不要重试」
    expect(error.message).toContain('不要');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('主动消息额度用尽时，不再发注定失败的主动请求', async () => {
    const quota = new ProactiveQuota(1);
    quota.record('group', 'g-quota'); // 月度额度已用完
    const send = vi.fn(async (target: ReplyTarget) => {
      if (target.msgId !== undefined) throw new Error('回复消息msg_id已过期');
      return { ok: true };
    });
    await expect(
      sendWithPassiveFallback(
        send,
        { scope: 'group', targetId: 'g-quota', msgId: 'm1' },
        undefined,
        quota,
      ),
    ).rejects.toThrow(/主动消息/);
    // 只试了被动那一次，没有再发主动推送
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('主动推送成功后记账', async () => {
    const quota = new ProactiveQuota(4);
    const send = vi.fn(async (target: ReplyTarget) => {
      if (target.msgId !== undefined) throw new Error('回复消息msg_id已过期');
      return { ok: true };
    });
    await sendWithPassiveFallback(
      send,
      { scope: 'group', targetId: 'g-count', msgId: 'm1' },
      undefined,
      quota,
    );
    expect(quota.used('group', 'g-count')).toBe(1);
  });
});
