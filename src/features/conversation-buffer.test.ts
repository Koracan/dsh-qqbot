import { describe, it, expect } from 'vitest';
import { ConversationBuffer, conversationKey, type ConversationEntry } from './conversation-buffer.ts';

function entry(content: string, senderId = 'u1'): ConversationEntry {
  return { senderId, content, timestamp: Date.now() };
}

describe('ConversationBuffer', () => {
  it('drain 取出并清空（下次调用只剩新消息）', () => {
    const buffer = new ConversationBuffer();
    const key = conversationKey('group', 'g1');

    buffer.append(key, entry('第一条'));
    buffer.append(key, entry('第二条'));

    const drained = buffer.drain(key);
    expect(drained.map((e) => e.content)).toEqual(['第一条', '第二条']);
    expect(buffer.size(key)).toBe(0);
    expect(buffer.drain(key)).toEqual([]);
  });

  it('不同 peer 的缓冲互不干扰', () => {
    const buffer = new ConversationBuffer();
    const a = conversationKey('group', 'g1');
    const b = conversationKey('group', 'g2');

    buffer.append(a, entry('A'));
    buffer.append(b, entry('B'));

    expect(buffer.drain(a).map((e) => e.content)).toEqual(['A']);
    expect(buffer.size(b)).toBe(1);
  });

  it('超出上限时丢最旧的', () => {
    const buffer = new ConversationBuffer(2);
    const key = conversationKey('c2c', 'u1');

    buffer.append(key, entry('1'));
    buffer.append(key, entry('2'));
    buffer.append(key, entry('3'));

    expect(buffer.drain(key).map((e) => e.content)).toEqual(['2', '3']);
  });

  it('peek 不移除', () => {
    const buffer = new ConversationBuffer();
    const key = conversationKey('c2c', 'u1');
    buffer.append(key, entry('x'));
    expect(buffer.peek(key)).toHaveLength(1);
    expect(buffer.size(key)).toBe(1);
  });

  it('clear 清空某 peer', () => {
    const buffer = new ConversationBuffer();
    const key = conversationKey('c2c', 'u1');
    buffer.append(key, entry('x'));
    buffer.clear(key);
    expect(buffer.size(key)).toBe(0);
  });
});
