import { describe, expect, it, vi } from 'vitest';
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import { MemberDirectory } from '../features/member-directory.ts';
import { renderMentions } from '../transport/mentions.ts';
import { collectInboundMembers, mentionDirectory } from './mention-directory.ts';
import type { Logger } from '../types.ts';

const A = '7A3B9C1D5E2F4A6B8C0D1E3F5A7B9C2D';
const B = '1F2E3D4C5B6A79880716253443526170';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** 造一条群消息：author 带群内昵称，mentions 带被 @ 的人 */
function groupMessage(overrides: Record<string, unknown> = {}): QQBotInboundMessage {
  return {
    kind: 'group',
    senderId: A,
    senderName: '张三三',
    author: { id: A, name: '张三三' },
    groupOpenid: 'group-1',
    content: '你好',
    raw: { author: { member_openid: A, member_nickname: '张三', username: '张三三', member_role: 'admin' } },
    ...overrides,
  } as unknown as QQBotInboundMessage;
}

function createCtx(message: QQBotInboundMessage): MiddlewareContext {
  return { message, state: {} } as unknown as MiddlewareContext;
}

describe('collectInboundMembers', () => {
  it('群聊记下说话人：member_openid + 群内昵称 + 角色', () => {
    expect(collectInboundMembers(groupMessage())).toEqual({
      scope: 'group',
      targetId: 'group-1',
      users: [{ openid: A, name: '张三', role: 'admin' }],
    });
  });

  it('同时记下被 @ 的人（含没说过话的）', () => {
    const batch = collectInboundMembers(groupMessage({
      mentions: [{ member_openid: B, member_nickname: '李四', scope: 'single' }],
    }));

    expect(batch?.users).toEqual([
      { openid: A, name: '张三', role: 'admin' },
      { openid: B, name: '李四' },
    ]);
  });

  it('@全体 与自己被 @ 的条目都不进目录', () => {
    const batch = collectInboundMembers(groupMessage({
      mentions: [{ scope: 'all' }, { member_openid: B, is_you: true }],
    }));

    expect(batch?.users).toHaveLength(1);
  });

  it('私聊用 user_openid 当 id，会话键是对方 openid', () => {
    const batch = collectInboundMembers({
      kind: 'c2c',
      senderId: B,
      senderName: '李四',
      author: { id: B, name: '李四' },
      raw: { author: { user_openid: B, username: '李四' } },
    } as unknown as QQBotInboundMessage);

    expect(batch).toEqual({ scope: 'c2c', targetId: B, users: [{ openid: B, name: '李四' }] });
  });

  it('群聊缺 group_openid 时回落到发送者（与 inbound.ts 的 peerId 推导一致）', () => {
    const batch = collectInboundMembers(groupMessage({ groupOpenid: undefined }));
    expect(batch?.targetId).toBe(A);
  });

  it('频道/私信类 kind 不登记', () => {
    expect(collectInboundMembers(groupMessage({ kind: 'guild' }))).toBeUndefined();
    expect(collectInboundMembers(groupMessage({ kind: 'dm' }))).toBeUndefined();
  });

  it('拿不到任何 id 时不登记', () => {
    expect(collectInboundMembers({
      kind: 'group',
      raw: {},
      author: {},
    } as unknown as QQBotInboundMessage)).toBeUndefined();
  });
});

describe('mentionDirectory', () => {
  it('把成员登记进共享目录，再放行后面的中间件', async () => {
    const directory = new MemberDirectory();
    const next = vi.fn(async () => {});

    await mentionDirectory({ directory })(createCtx(groupMessage()), next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(directory.resolve('group', 'group-1', '张三')).toMatchObject({ ok: true, member: { openid: A } });
  });

  it('正文与 state 一字不改（只读中间件）', async () => {
    const ctx = createCtx(groupMessage({ content: `<@${B}> 你看下` }));
    await mentionDirectory({ directory: new MemberDirectory() })(ctx, vi.fn(async () => {}));

    expect(ctx.message.content).toBe(`<@${B}> 你看下`);
    expect(ctx.state).toEqual({});
  });

  it('没 @bot 的群消息也会登记（门控在它之后）', async () => {
    const directory = new MemberDirectory();
    const ctx = createCtx(groupMessage({ rawEventType: 'GROUP_MESSAGE_CREATE' }));

    await mentionDirectory({ directory })(ctx, vi.fn(async () => {}));

    expect(directory.size('group', 'group-1')).toBe(1);
  });

  it('登记失败只 warn，消息照常放行', async () => {
    const logger = createLogger();
    const broken = {
      record: () => { throw new Error('磁盘炸了'); },
    } as unknown as MemberDirectory;
    const next = vi.fn(async () => {});

    await mentionDirectory({ directory: broken, logger })(createCtx(groupMessage()), next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('成员目录登记失败'));
  });

  it('debug 关闭时不写日志（昵称不落 debug 日志）', async () => {
    const logger = createLogger();
    await mentionDirectory({ directory: new MemberDirectory(), logger })(createCtx(groupMessage()), vi.fn(async () => {}));
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it('debug 打开时只记人数与会话键', async () => {
    const logger = createLogger();
    await mentionDirectory({ directory: new MemberDirectory(), logger, debug: true })(
      createCtx(groupMessage()),
      vi.fn(async () => {}),
    );

    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('key=group:group-1'));
  });
});

describe('两步闭环：入站登记 → 目录解析 → 出站渲染', () => {
  it('群里 @ 一个只被 @ 过、从没说过话的群友', async () => {
    const directory = new MemberDirectory();
    const next = vi.fn(async () => {});

    // 张三说话时：记下张三
    await mentionDirectory({ directory })(createCtx(groupMessage()), next);
    // 张三分消息 @ 李四：李四虽然没说过话，也被记下
    await mentionDirectory({ directory })(createCtx(groupMessage({
      raw: { author: { member_openid: A, member_nickname: '张三' } },
      mentions: [{ member_openid: B, member_nickname: '李四', scope: 'single' }],
    })), next);

    const resolved = directory.resolve('group', 'group-1', '李四');
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error('unreachable');

    // 名字 → 本群 member_openid → 平台标记：模型全程只写了名字
    expect(renderMentions('<at:李四> 你刚才问的那个我看下',
      () => ({ kind: 'user', openid: resolved.member.openid, label: '李四' })))
      .toBe(`<qqbot-at-user id="${B}" /> 你刚才问的那个我看下`);
  });
});
