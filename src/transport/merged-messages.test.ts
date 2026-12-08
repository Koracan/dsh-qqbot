import { describe, it, expect } from 'vitest';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { mergePreservingAuthors, readMergedMessages, MERGED_MESSAGES_KEY } from './merged-messages.ts';
import { senderLabel, shortSenderId } from './sender.ts';

/** 造一个最小中间件上下文 */
function makeCtx(options: {
  senderId: string;
  senderName?: string;
  content: string;
  wasMentioned?: boolean;
  attachments?: Array<{ content_type: string; filename: string; size: number; url: string }>;
}): MiddlewareContext {
  const state: Record<string, unknown> = {
    mention: { wasMentioned: options.wasMentioned ?? false },
  };
  return {
    message: {
      senderId: options.senderId,
      ...(options.senderName !== undefined ? { senderName: options.senderName } : {}),
      content: options.content,
      ...(options.attachments !== undefined ? { attachments: options.attachments } : {}),
    },
    state,
  } as unknown as MiddlewareContext;
}

describe('mergePreservingAuthors', () => {
  it('保留每条消息各自的发送者（SDK 默认合并会只留第一个人的署名）', () => {
    const a = makeCtx({ senderId: 'AAAA1111BBBB2222', senderName: '花宇睿', content: '废物' });
    const b = makeCtx({ senderId: 'CCCC3333DDDD4444', senderName: 'Sayaki', content: '听到没她是在数格子' });

    const survivor = mergePreservingAuthors([a, b]);
    const messages = readMergedMessages(survivor.state);

    expect(messages).toHaveLength(2);
    expect(messages?.[0]).toMatchObject({ senderId: 'AAAA1111BBBB2222', senderName: '花宇睿', content: '废物' });
    expect(messages?.[1]).toMatchObject({ senderId: 'CCCC3333DDDD4444', senderName: 'Sayaki', content: '听到没她是在数格子' });
  });

  it('合并后的正文带署名（模型侧也能看清谁说了什么）', () => {
    const a = makeCtx({ senderId: 'AAAA1111BBBB2222', senderName: '花宇睿', content: '废物' });
    const b = makeCtx({ senderId: 'CCCC3333DDDD4444', senderName: 'Sayaki', content: '听到没她是在数格子' });

    const survivor = mergePreservingAuthors([a, b]);
    expect(survivor.message.content).toBe('[花宇睿 (AAAA1111…)] 废物\n[Sayaki (CCCC3333…)] 听到没她是在数格子');
  });

  it('附件全部并入（附件下载中间件在合并之后运行）', () => {
    const a = makeCtx({ senderId: 'A', senderName: '花宇睿', content: '废物' });
    const b = makeCtx({
      senderId: 'B',
      senderName: 'Sayaki',
      content: '图片',
      attachments: [{ content_type: 'image/png', filename: 'a.png', size: 1, url: 'u' }],
    });

    const survivor = mergePreservingAuthors([a, b]);
    expect(survivor.message.attachments).toHaveLength(1);
  });

  it('只有一条时不改动', () => {
    const a = makeCtx({ senderId: 'A', senderName: '花宇睿', content: '废物' });
    const survivor = mergePreservingAuthors([a]);
    expect(survivor.message.content).toBe('废物');
    expect(readMergedMessages(survivor.state)).toBeUndefined();
  });

  it('state 上的清单可被读回', () => {
    const a = makeCtx({ senderId: 'A', content: 'x' });
    const b = makeCtx({ senderId: 'B', content: 'y' });
    const survivor = mergePreservingAuthors([a, b]);
    expect((survivor.state as Record<string, unknown>)[MERGED_MESSAGES_KEY]).toBeDefined();
  });
});

describe('senderLabel', () => {
  it('openid 截断到前 8 位', () => {
    expect(shortSenderId('B3161A380EE7A2D18E0C0C9E04B7CA74')).toBe('B3161A38…');
    expect(shortSenderId('short')).toBe('short');
  });

  it('有名字时给「名字 (短id)」', () => {
    expect(senderLabel('Sayaki', 'B3161A380EE7A2D18E0C0C9E04B7CA74')).toBe('Sayaki (B3161A38…)');
  });

  it('没名字时只给短 id', () => {
    expect(senderLabel(undefined, 'B3161A380EE7A2D18E0C0C9E04B7CA74')).toBe('B3161A38…');
  });
});
