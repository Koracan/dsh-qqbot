import { describe, expect, it, vi } from 'vitest';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { inboundMentionText } from './inbound-mentions.ts';

const A = '7A3B9C1D5E2F4A6B8C0D1E3F5A7B9C2D';
const B = '1F2E3D4C5B6A79880716253443526170';
const SELF = 'FFEEDDCCBBAA99887766554433221100';

function createCtx(content: string, mentions?: unknown[], kind: string = 'group'): MiddlewareContext {
  return { message: { content, kind, mentions }, state: {} } as unknown as MiddlewareContext;
}

describe('inboundMentionText', () => {
  it('把 <@member_openid> 换成 @昵称，再放行后面的中间件', async () => {
    const ctx = createCtx(`<@${A}> 你看下`, [{ member_openid: A, member_nickname: '张三', scope: 'single' }]);
    const next = vi.fn(async () => {});

    await inboundMentionText()(ctx, next);

    expect(ctx.message.content).toBe('@张三 你看下');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('@全体成员 换成可读标签', async () => {
    const ctx = createCtx('<@all> 开会了', [{ scope: 'all' }]);
    await inboundMentionText()(ctx, vi.fn(async () => {}));
    expect(ctx.message.content).toBe('@全体成员 开会了');
  });

  it('机器人自己的标记原样保留（@ 门控靠它兜底判定）', async () => {
    const ctx = createCtx(`<@${SELF}> 你好 <@${A}>`, [
      { member_openid: SELF, is_you: true },
      { member_openid: A, member_nickname: '张三' },
    ]);
    await inboundMentionText()(ctx, vi.fn(async () => {}));

    expect(ctx.message.content).toBe(`<@${SELF}> 你好 @张三`);
  });

  it('配置里的 appId 形式也保留（部分部署用 appId 当 @bot 标记）', async () => {
    const ctx = createCtx('<@!app-123> 你好 <@' + B + '>', [{ member_openid: B, member_nickname: '李四' }]);
    await inboundMentionText({ selfId: 'app-123' })(ctx, vi.fn(async () => {}));

    expect(ctx.message.content).toBe('<@!app-123> 你好 @李四');
  });

  it('未知 id 用短标识兜底（不把整段裸 openid 塞进上下文）', async () => {
    const ctx = createCtx(`<@${B}> hi`);
    await inboundMentionText()(ctx, vi.fn(async () => {}));

    expect(ctx.message.content).toBe(`@${B.slice(0, 8)}… hi`);
  });

  it('没有标记时不动正文，也不动 state', async () => {
    const ctx = createCtx('普通文本 带 空格');
    const before = { ...ctx.message };
    await inboundMentionText()(ctx, vi.fn(async () => {}));

    expect(ctx.message.content).toBe('普通文本 带 空格');
    expect(ctx.message).toEqual(before);
  });
});

