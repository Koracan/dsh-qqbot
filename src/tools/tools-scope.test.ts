/**
 * 工具子入口的 scope 隔离验证（要求 2）
 *
 * 用真实的 `@deepseek-ai/cordis` + `@deepseek-ai/dsh-scope` + `@deepseek-ai/dsh-tools`
 * 复现「preset 内声明的工具只对该 preset 生效」这条契约：
 *
 *   - 在 scope 内 `ctx.get('tools').register(...)` → 落在该 scope 的层；
 *   - 根视图 `tools.schemas()` 看不到它 → 宿主其它会话零污染。
 *
 * 这正是把工具从主插件的根 ctx 注册迁到 preset 声明后想要的效果。
 */
import { describe, it, expect, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as toolsPlugin from './index.ts';
import { QQBotServiceImpl } from '../service/qqbot-service.ts';
import { MemberDirectory } from '../features/member-directory.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { SessionManager } from '../session/index.ts';
import type { ReplyTarget } from '../types.ts';

/** 一条已发送的消息 */
interface SentMessage {
  target: ReplyTarget;
  content: string;
}

/** 测试用的「本轮发送者」openid（群里是 member_openid） */
const SENDER = '7A3B9C1D5E2F4A6B8C0D1E3F5A7B9C2D';

/** 最小可用的 qqbot 服务（工具只用到它的能力形状）；failAt 指定第几次发送抛错 */
function createFakeService(
  sent?: SentMessage[],
  failAt?: number,
  directory: MemberDirectory = new MemberDirectory(),
): QQBotServiceImpl {
  let calls = 0;
  const service = new QQBotServiceImpl(
    {
      appId: 'test',
      appSecret: 'test',
      requireMention: true,
      autoReply: false,
      textChunkLimit: 4500,
      vision: { enabled: false },
      sendFile: { restrictPaths: true, extraRoots: [] },
    } as unknown as ImQQBotConfig,
    { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    { directory },
  );
  service.attach({
    textSender: {
      sendMarkdown: async (target: ReplyTarget, content: string) => {
        calls += 1;
        if (calls === failAt) throw new Error('fake send failure');
        sent?.push({ target, content });
      },
    },
    mediaSender: {
      sendImage: async () => ({ upload: { file_uuid: 'x' } }),
      sendVideo: async () => ({ upload: { file_uuid: 'x' } }),
      sendVoice: async () => ({ upload: { file_uuid: 'x' } }),
      sendFile: async () => ({ upload: { file_uuid: 'x' } }),
    },
    manager: {
      findByAgent: (agent: unknown) => (agent === 'agent-1'
        ? {
          replyTarget: { scope: 'group', targetId: 'group-1', msgId: 'msg-1' },
          scope: 'group',
          peerId: 'group-1',
          senderId: SENDER,
        }
        : undefined),
    } as unknown as SessionManager,
  });
  return service;
}

/** 造一个带 tools 服务的宿主 ctx */
function createHost(): { root: Context; tools: ToolRuntime } {
  const root = new Context();
  // dsh-tools 依赖 systemPrompt 服务；这里给个最小替身
  root.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} });
  const tools = new ToolRuntime(root, 'tools');
  return { root, tools };
}

describe('tools 子入口的 scope 隔离', () => {
  it('工具注册在 preset scope 层，根视图不可见（对宿主其它会话零侵入）', async () => {
    const { root, tools } = createHost();
    root.provide('qqbot', createFakeService());

    const scope = createScope(root, {});
    const presetKey = scopeOf(scope.ctx);

    await scope.ctx.plugin(toolsPlugin);

    // preset 视角：三个工具都在（describe_image 因 vision 未启用而不注册）
    expect(tools.schemas(presetKey).map((s) => s.name).sort()).toEqual([
      'qqbot_members',
      'qqbot_send_file',
      'qqbot_send_message',
    ]);

    // 根视角：宿主其它会话看不到任何 QQ 工具
    expect(tools.schemas().map((s) => s.name)).toEqual([]);
  });

  it('未声明 qqbot 服务的 scope 不会注册工具', async () => {
    const { root, tools } = createHost();
    // 不 provide('qqbot')：inject 依赖不满足 → 插件保持 pending
    const scope = createScope(root, {});
    const presetKey = scopeOf(scope.ctx);

    await scope.ctx.plugin(toolsPlugin);

    expect(tools.schemas(presetKey).map((s) => s.name)).toEqual([]);
    expect(tools.schemas().map((s) => s.name)).toEqual([]);
  });

  it('qqbot_send_message 经 qqbot 服务投递到当前会话', async () => {
    const { root, tools } = createHost();
    const sent: SentMessage[] = [];
    root.provide('qqbot', createFakeService(sent));

    const scope = createScope(root, {});
    const presetKey = scopeOf(scope.ctx);
    await scope.ctx.plugin(toolsPlugin);

    const definition = tools.get('qqbot_send_message', presetKey);
    expect(definition).toBeDefined();

    const result = await definition?.execute(
      { text: ['你好'] },
      { signal: new AbortController().signal, agent: 'agent-1' },
    );

    expect(result).toEqual({ target: 'group:group-1', count: 1, length: 2, mentions: [] });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.content).toBe('你好');
    expect(sent[0]?.target.targetId).toBe('group-1');
  });

  it('一次调用按顺序发送多条消息，并汇总条数与总字数', async () => {
    const { root, tools } = createHost();
    const sent: SentMessage[] = [];
    root.provide('qqbot', createFakeService(sent));

    const scope = createScope(root, {});
    const presetKey = scopeOf(scope.ctx);
    await scope.ctx.plugin(toolsPlugin);

    const definition = tools.get('qqbot_send_message', presetKey);
    expect(definition).toBeDefined();

    // 模型需要从 schema 看出 text 是数组，否则不会主动合并多条消息
    const parameters = definition?.parameters as {
      properties?: Record<string, { type?: string; items?: { type?: string } }>;
    };
    expect(parameters.properties?.text).toMatchObject({ type: 'array', items: { type: 'string' } });

    const result = await definition?.execute(
      { text: ['第一段', '第二段'] },
      { signal: new AbortController().signal, agent: 'agent-1' },
    );

    expect(sent.map((message) => message.content)).toEqual(['第一段', '第二段']);
    expect(result).toEqual({ target: 'group:group-1', count: 2, length: 6, mentions: [] });
  });

  it('拒绝裸字符串（包括 JSON 编码的数组），一条都不发', async () => {
    const { root, tools } = createHost();
    const sent: SentMessage[] = [];
    root.provide('qqbot', createFakeService(sent));

    const scope = createScope(root, {});
    const presetKey = scopeOf(scope.ctx);
    await scope.ctx.plugin(toolsPlugin);

    const definition = tools.get('qqbot_send_message', presetKey);
    const exec = { signal: new AbortController().signal, agent: 'agent-1' };

    await expect(definition?.execute({ text: '单条消息' }, exec))
      .rejects.toThrow('non-empty array of strings');
    // 模型曾把数组 JSON.stringify 成字符串；必须拒绝，不能原样当成一条消息发出去
    await expect(definition?.execute({ text: '["第一段","第二段"]' }, exec))
      .rejects.toThrow('JSON-encoded string');
    expect(sent).toHaveLength(0);
  });

  it('参数非法时一条都不发', async () => {
    const { root, tools } = createHost();
    const sent: SentMessage[] = [];
    root.provide('qqbot', createFakeService(sent));

    const scope = createScope(root, {});
    const presetKey = scopeOf(scope.ctx);
    await scope.ctx.plugin(toolsPlugin);

    const definition = tools.get('qqbot_send_message', presetKey);
    const exec = { signal: new AbortController().signal, agent: 'agent-1' };

    await expect(definition?.execute({ text: [] }, exec)).rejects.toThrow('non-empty');
    await expect(definition?.execute({ text: ['好的', '   '] }, exec)).rejects.toThrow('text[1]');
    expect(sent).toHaveLength(0);
  });

  it('中途失败时停止发送并报告已送达数量', async () => {
    const { root, tools } = createHost();
    const sent: SentMessage[] = [];
    root.provide('qqbot', createFakeService(sent, 2));

    const scope = createScope(root, {});
    const presetKey = scopeOf(scope.ctx);
    await scope.ctx.plugin(toolsPlugin);

    const definition = tools.get('qqbot_send_message', presetKey);

    await expect(definition?.execute(
      { text: ['第一条', '第二条', '第三条'] },
      { signal: new AbortController().signal, agent: 'agent-1' },
    )).rejects.toThrow('message 2/3 failed (1/3 delivered): fake send failure');

    expect(sent.map((message) => message.content)).toEqual(['第一条']);
  });
});

  it('<at:sender> 经工具解析成本轮发送者的平台标记', async () => {
    const { root, tools } = createHost();
    const sent: SentMessage[] = [];
    const directory = new MemberDirectory();
    directory.record('group', 'group-1', [{ openid: SENDER, name: '张三' }]);
    root.provide('qqbot', createFakeService(sent, undefined, directory));

    const scope = createScope(root, {});
    const presetKey = scopeOf(scope.ctx);
    await scope.ctx.plugin(toolsPlugin);

    const definition = tools.get('qqbot_send_message', presetKey);
    const result = await definition?.execute(
      { text: ['<at:sender> 收到'] },
      { signal: new AbortController().signal, agent: 'agent-1' },
    );

    expect(sent.map((message) => message.content)).toEqual([`<qqbot-at-user id="${SENDER}" /> 收到`]);
    expect(result).toMatchObject({ mentions: ['张三'] });
  });

  it('@ 名字写错时一条都不发，报错带上可选的人', async () => {
    const { root, tools } = createHost();
    const sent: SentMessage[] = [];
    const directory = new MemberDirectory();
    directory.record('group', 'group-1', [{ openid: SENDER, name: '张三' }]);
    root.provide('qqbot', createFakeService(sent, undefined, directory));

    const scope = createScope(root, {});
    const presetKey = scopeOf(scope.ctx);
    await scope.ctx.plugin(toolsPlugin);

    const definition = tools.get('qqbot_send_message', presetKey);
    await expect(definition?.execute(
      { text: ['第一条', '<at:不存在> 第二条'] },
      { signal: new AbortController().signal, agent: 'agent-1' },
    )).rejects.toThrow(/可以 @ 的人：/);
    // 第二条解析失败 → 第一条也不发（不留半截状态）
    expect(sent).toHaveLength(0);
  });

  it('qqbot_members 列出可 @ 的人，只给短标识', async () => {
    const { root, tools } = createHost();
    const directory = new MemberDirectory();
    directory.record('group', 'group-1', [{ openid: SENDER, name: '张三', role: 'admin' }]);
    root.provide('qqbot', createFakeService(undefined, undefined, directory));

    const scope = createScope(root, {});
    const presetKey = scopeOf(scope.ctx);
    await scope.ctx.plugin(toolsPlugin);

    const definition = tools.get('qqbot_members', presetKey);
    const result = await definition?.execute({}, { signal: new AbortController().signal, agent: 'agent-1' });

    expect(result).toEqual({
      target: 'group:group-1',
      count: 1,
      members: [{ id: SENDER.slice(0, 8), name: '张三', role: 'admin' }],
    });
    expect(JSON.stringify(result)).not.toContain(SENDER);
  });
