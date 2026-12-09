import { describe, expect, it, vi } from 'vitest';
import type { ImQQBotConfig } from '../config.ts';
import { ConfigSchema } from '../config.ts';
import { MemberDirectory } from '../features/member-directory.ts';
import { MentionError } from '../features/mention-targets.ts';
import { QQBotServiceImpl } from './qqbot-service.ts';
import type { MediaSenderLike } from '../media/send-media.ts';
import type { SessionManager } from '../session/index.ts';
import type { Logger, ReplyTarget } from '../types.ts';

const A = '7A3B9C1D5E2F4A6B8C0D1E3F5A7B9C2D';
const B = '1F2E3D4C5B6A79880716253443526170';
const GROUP: ReplyTarget = { scope: 'group', targetId: 'g1', msgId: 'msg-1' };

interface Sent { target: ReplyTarget; content: string; keyboard?: unknown }

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function createConfig(mention: Partial<ImQQBotConfig['mention']> = {}): ImQQBotConfig {
  return ConfigSchema({
    appId: 'app',
    appSecret: 'secret',
    mention: { enabled: true, allowOthers: true, allowEveryone: false, ...mention },
  } as ImQQBotConfig);
}

/** 造一个可发送的 service：目录预置张三/李四，manager 认得 agent-1 */
function createService(options: { mention?: Partial<ImQQBotConfig['mention']>; directory?: MemberDirectory } = {}) {
  const sent: Sent[] = [];
  const directory = options.directory ?? new MemberDirectory();
  const service = new QQBotServiceImpl(createConfig(options.mention), createLogger(), { directory });
  const mediaSender: MediaSenderLike = {
    sendImage: async () => ({ upload: { file_uuid: 'x' } }),
    sendVideo: async () => ({ upload: { file_uuid: 'x' } }),
    sendVoice: async () => ({ upload: { file_uuid: 'x' } }),
    sendFile: async () => ({ upload: { file_uuid: 'x' } }),
  };
  service.attach({
    textSender: {
      sendMarkdown: async (target: ReplyTarget, content: string, opts?: { keyboard?: unknown }) => {
        sent.push({ target, content, ...(opts?.keyboard !== undefined ? { keyboard: opts.keyboard } : {}) });
      },
    },
    mediaSender,
    manager: {
      findByAgent: (agent: unknown) => (agent === 'agent-1'
        ? { scope: 'group', peerId: 'g1', senderId: A, replyTarget: GROUP }
        : undefined),
    } as unknown as SessionManager,
  });
  return { service, sent, directory };
}

function seededDirectory(): MemberDirectory {
  const directory = new MemberDirectory();
  directory.record('group', 'g1', [{ openid: A, name: '张三' }, { openid: B, name: '李四' }]);
  return directory;
}

describe('sendMessage — 普通发送', () => {
  it('没有占位符时原样发出，mentions 为空', async () => {
    const { service, sent } = createService();
    const result = await service.sendMessage(GROUP, '你好');

    expect(result).toEqual({ chunks: 1, mentions: [] });
    expect(sent.map((message) => message.content)).toEqual(['你好']);
  });

  it('长文本仍然切分，chunks 与实际条数一致', async () => {
    const { service, sent } = createService();
    const result = await service.sendMessage(GROUP, `${'a'.repeat(3000)}\n${'b'.repeat(3000)}`);

    expect(result.chunks).toBe(2);
    expect(sent).toHaveLength(2);
  });
});

describe('sendMessage — @ 解析与渲染', () => {
  it('把 <at:昵称> 渲染成本群 member_openid 的平台标记', async () => {
    const { service, sent } = createService({ directory: seededDirectory() });
    const result = await service.sendMessage(GROUP, '<at:李四> 你看下');

    expect(result.mentions).toEqual(['李四']);
    expect(sent[0]?.content).toBe(`<qqbot-at-user id="${B}" /> 你看下`);
  });

  it('<at:sender> 需要 sameSession + senderId', async () => {
    const { service, sent } = createService({ directory: seededDirectory() });

    await expect(service.sendMessage(GROUP, '<at:sender> 收到')).rejects.toThrow(/只对当前会话有效/);
    expect(sent).toHaveLength(0);

    const result = await service.sendMessage(GROUP, '<at:sender> 收到', { sameSession: true, senderId: A });
    expect(result.mentions).toEqual(['张三']);
    expect(sent[0]?.content).toBe(`<qqbot-at-user id="${A}" /> 收到`);
  });

  it('一条消息里多个 @ 各自渲染，标签去重后回报', async () => {
    const { service, sent } = createService({ directory: seededDirectory() });
    const result = await service.sendMessage(GROUP, '<at:张三> 和 <at:李四> 都看下，<at:张三> 你先', {
      sameSession: true,
      senderId: A,
    });

    expect(result.mentions).toEqual(['张三', '李四']);
    expect(sent[0]?.content).toBe(
      `<qqbot-at-user id="${A}" /> 和 <qqbot-at-user id="${B}" /> 都看下，<qqbot-at-user id="${A}" /> 你先`,
    );
  });

  it('未知成员：抛 MentionError，一条都不发（不留半截状态）', async () => {
    const { service, sent } = createService({ directory: seededDirectory() });
    await expect(service.sendMessage(GROUP, '<at:王五> 在吗')).rejects.toBeInstanceOf(MentionError);
    await expect(service.sendMessage(GROUP, '<at:王五> 在吗')).rejects.toThrow(/可以 @ 的人：/);
    expect(sent).toHaveLength(0);
  });

  it('手写裸标记被拒收（群里不会解析，id 也跨群无效）', async () => {
    const { service, sent } = createService({ directory: seededDirectory() });
    await expect(service.sendMessage(GROUP, `挡一下 <@${A}>`)).rejects.toThrow(/不要手写 @ 标记/);
    await expect(service.sendMessage(GROUP, '<qqbot-at-user id="x" /> 挡一下')).rejects.toThrow(/不要手写 @ 标记/);
    expect(sent).toHaveLength(0);
  });

  it('mention.enabled=false：带占位符拒收，普通消息不受影响', async () => {
    const { service, sent } = createService({ directory: seededDirectory(), mention: { enabled: false } });
    await expect(service.sendMessage(GROUP, '<at:张三> 在吗')).rejects.toThrow(/mention\.enabled=false/);
    expect(sent).toHaveLength(0);

    await expect(service.sendMessage(GROUP, '在吗')).resolves.toMatchObject({ mentions: [] });
    expect(sent).toHaveLength(1);
  });
});

describe('sendMessage — @全体成员 额度', () => {
  it('开启后可用，同一天第二次直接拒绝（平台每天 1 次）', async () => {
    const { service, sent } = createService({ mention: { allowEveryone: true } });

    const first = await service.sendMessage(GROUP, '<at:all> 开会了');
    expect(first.mentions).toEqual(['@全体成员']);
    expect(sent[0]?.content).toBe('<qqbot-at-everyone /> 开会了');

    await expect(service.sendMessage(GROUP, '<at:all> 再开一次')).rejects.toThrow(/今天已经在这个群里 @过全体/);
    expect(sent).toHaveLength(1);
  });

  it('未开启时拒绝，并指出配置开关', async () => {
    const { service, sent } = createService();
    await expect(service.sendMessage(GROUP, '<at:all> 开会')).rejects.toThrow(/mention\.allowEveryone=false/);
    expect(sent).toHaveLength(0);
  });
});

describe('mentionables / resolveSenderId', () => {
  it('列出本会话可 @ 的人：只给短标识，不给完整 openid', () => {
    const { service } = createService({ directory: seededDirectory() });
    const result = service.mentionables('agent-1');

    expect(result).toEqual({
      scope: 'group',
      targetId: 'g1',
      members: [
        expect.objectContaining({ id: A.slice(0, 8), name: '张三' }),
        expect.objectContaining({ id: B.slice(0, 8), name: '李四' }),
      ],
    });
    expect(JSON.stringify(result)).not.toContain(A);
  });

  it('非 QQ 会话返回 undefined', () => {
    const { service } = createService();
    expect(service.mentionables('unknown-agent')).toBeUndefined();
    expect(service.mentionables(undefined)).toBeUndefined();
  });

  it('resolveSenderId 取当前会话发送者', () => {
    const { service } = createService();
    expect(service.resolveSenderId('agent-1')).toBe(A);
    expect(service.resolveSenderId('unknown-agent')).toBeUndefined();
  });
});
