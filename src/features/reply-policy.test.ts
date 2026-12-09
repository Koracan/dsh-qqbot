/**
 * DialogTracker 的连续对话判定。
 *
 * 「连续对话」是打分器追问加分的前提：同一个人、机器人回过他、
 * 中间没有别的群友插话。三条缺一不可，任何一条不成立都不该加分——
 * 被打断之后的「为什么」可能是在问别人。
 */
import { describe, it, expect } from 'vitest';
import { DialogTracker } from './reply-policy.ts';

const key = 'group:g1';

describe('DialogTracker 连续对话判定', () => {
  it('同一人、机器人回过话 → 下一条算延续', () => {
    const tracker = new DialogTracker();

    expect(tracker.observeIncoming(key, 'A')).toBe(false); // 会话第一句
    tracker.noteBotReply(key, '我是小鲸鱼');

    expect(tracker.observeIncoming(key, 'A')).toBe(true);
  });

  it('中间有别人插话 → 不算延续', () => {
    const tracker = new DialogTracker();

    tracker.observeIncoming(key, 'A');
    tracker.noteBotReply(key, '回 A');
    tracker.observeIncoming(key, 'B');
    tracker.noteBotReply(key, '回 B');

    // A 回来接着刚才的话题也不算：中间 B 已经插过话
    expect(tracker.observeIncoming(key, 'A')).toBe(false);
  });

  it('机器人没回过话 → 同一个人连发两句也不算延续', () => {
    const tracker = new DialogTracker();

    tracker.observeIncoming(key, 'A');

    expect(tracker.observeIncoming(key, 'A')).toBe(false);
  });

  it('机器人主动推送不会凭空开启一轮连续对话', () => {
    const tracker = new DialogTracker();

    tracker.noteBotReply(key, '主动播报');

    expect(tracker.observeIncoming(key, 'A')).toBe(false);
  });

  it('延续判定用一次即消费：判定过之后需要机器人再回话', () => {
    const tracker = new DialogTracker();

    tracker.observeIncoming(key, 'A');
    tracker.noteBotReply(key, '回一句');
    expect(tracker.observeIncoming(key, 'A')).toBe(true);

    // 机器人还没回第二句
    expect(tracker.observeIncoming(key, 'A')).toBe(false);
  });

  it('clear 同时清掉发言记录与连续对话状态', () => {
    const tracker = new DialogTracker();

    tracker.observeIncoming(key, 'A');
    tracker.noteBotReply(key, '回一句');
    tracker.clear(key);

    expect(tracker.lastBotReply(key)).toBeUndefined();
    expect(tracker.observeIncoming(key, 'A')).toBe(false);
  });

  it('记录机器人发言：去空白，空内容不留正文', () => {
    const tracker = new DialogTracker();

    tracker.noteBotReply(key, '   ');
    expect(tracker.lastBotReply(key)).toBeUndefined();

    tracker.noteBotReply(key, ' 你好 ');
    expect(tracker.lastBotReply(key)).toBe('你好');
  });
});
