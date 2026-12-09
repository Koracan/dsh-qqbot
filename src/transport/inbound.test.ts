/**
 * 入站流程测试 —— 要求 3（本地打分器 + 会话历史注入）
 *
 * 覆盖：
 *   - scored 模式下分数不够 → 不唤醒 agent，但消息进入累积缓冲；
 *   - 分数够 → 唤醒 agent，且 body 里带上「自上次调用至今」的完整历史；
 *   - mention 模式沿用 SDK 的 historyBuffer，不叠加自建缓冲。
 */
import { describe, it, expect, vi } from 'vitest';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { handleInbound } from './inbound.ts';
import { createReplyPolicy } from '../features/reply-policy.ts';
import { createValueScorer } from '../features/value-scorer.ts';
import { MERGED_MESSAGES_KEY } from './merged-messages.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { SessionManager, SessionRecord } from '../session/index.ts';
import type { Logger } from '../types.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function createConfig(overrides?: Partial<ImQQBotConfig>): ImQQBotConfig {
  return {
    appId: 'app',
    appSecret: 'secret',
    requireMention: true,
    autoReply: false,
    textChunkLimit: 4500,
    streaming: false,
    showToolResults: false,
    access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] },
    media: { enabled: false, maxMB: 200, ttlHours: 24 },
    vision: { enabled: false, provider: '', model: '', defaultPrompt: '', maxBytes: 1, maxTokens: 1, timeoutMs: 1 },
    sendFile: { restrictPaths: true, extraRoots: [] },
    scorer: { enabled: true, threshold: 0.5, minConfidence: 0.5, modelDir: '', samplesFile: '', maxEmbedChars: 500 },
    ...overrides,
  } as unknown as ImQQBotConfig;
}

/** 造一个入站中间件上下文 */
function createCtx(options: {
  scope: 'group' | 'c2c';
  content: string;
  wasMentioned?: boolean;
  history?: Array<{ senderId: string; content: string; timestamp: number; messageId: string }>;
  senderName?: string;
  /** 本条消息自带的附件（只有附件的消息用来验打分门控） */
  attachments?: Array<{ content_type: string; filename: string; size: number; url: string }>;
  /** 并发合并批次（state 上的清单） */
  merged?: Array<{
    senderId: string;
    senderName?: string;
    content: string;
    wasMentioned: boolean;
    attachments?: Array<{ content_type: string; filename: string; size: number; url: string }>;
  }>;
}): MiddlewareContext {
  const isGroup = options.scope === 'group';
  return {
    message: {
      kind: options.scope,
      senderId: 'user1',
      senderName: options.senderName ?? '小明',
      content: options.content,
      messageId: 'msg-1',
      timestamp: new Date().toISOString(),
      rawEventType: isGroup ? 'GROUP_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE',
      ...(isGroup ? { groupOpenid: 'group1' } : {}),
      attachments: options.attachments ?? [],
    },
    state: {
      mention: { wasMentioned: options.wasMentioned ?? false },
      ...(options.history !== undefined ? { history: options.history } : {}),
      ...(options.merged !== undefined ? { [MERGED_MESSAGES_KEY]: options.merged } : {}),
    },
    bot: { sendMarkdown: vi.fn(async () => {}) },
  } as unknown as MiddlewareContext;
}

/** 造一个记录 followup 内容的假 manager */
function createManager(): { manager: SessionManager; bodies: string[] } {
  const bodies: string[] = [];
  const record = {
    replyTarget: { scope: 'group', targetId: 'group1', msgId: 'msg-1' },
    agent: {
      followup: vi.fn((message: { content: Array<{ text?: string }> }) => {
        bodies.push(message.content.map((c) => c.text ?? '').join('\n'));
      }),
      whenIdle: vi.fn(async () => {}),
    },
  } as unknown as SessionRecord;
  const manager = {
    getOrCreate: vi.fn(async () => record),
  } as unknown as SessionManager;
  return { manager, bodies };
}

describe('handleInbound —— scored 模式', () => {
  const logger = createLogger();

  it('分数不够：不唤醒 agent，消息进入累积缓冲', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    // 用纯词法打分器（不加载模型），保证测试稳定
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.5 });

    const { manager, bodies } = createManager();
    await handleInbound(createCtx({ scope: 'group', content: '好的' }), manager, config, logger, policy);

    expect(bodies).toEqual([]);
    expect(policy.buffer.size('group:group1')).toBe(1);
  });

  it('分数够：唤醒 agent，并注入「自上次调用至今」的完整历史', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.5 });

    const { manager, bodies } = createManager();

    // 第一条：分数不够 → 被跳过，但留在缓冲里
    await handleInbound(
      createCtx({ scope: 'group', content: '今天群里在讨论排位赛' }),
      manager,
      config,
      logger,
      policy,
    );
    expect(bodies).toEqual([]);

    // 第二条：分数够 → 唤醒 agent，且带上第一条
    await handleInbound(
      createCtx({ scope: 'group', content: '帮我查下明天的天气' }),
      manager,
      config,
      logger,
      policy,
    );

    expect(bodies).toHaveLength(1);
    const body = bodies[0] ?? '';
    expect(body).toContain('[Chat history begins]');
    expect(body).toContain('今天群里在讨论排位赛');
    expect(body).toContain('[Chat history ends]');
    expect(body).toContain('[Current message]');
    expect(body).toContain('帮我查下明天的天气');
    // 当前消息不重复出现在历史段
    expect(body.indexOf('帮我查下明天的天气')).toBeGreaterThan(body.indexOf('[Chat history ends]'));

    // 缓冲已清空（下次调用从零开始）
    expect(policy.buffer.size('group:group1')).toBe(0);
  });

  it('scored 模式：私聊直接回（打分只作用于群聊）', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.5 });

    const { manager, bodies } = createManager();
    await handleInbound(
      createCtx({ scope: 'c2c', content: '好的' }),
      manager,
      config,
      logger,
      policy,
    );

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('好的');
  });

  it('scored 模式：私聊直接回（打分只作用于群聊）', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.5 });

    const { manager, bodies } = createManager();
    await handleInbound(
      createCtx({ scope: 'c2c', content: '好的' }),
      manager,
      config,
      logger,
      policy,
    );

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('好的');
  });

  it('scored 模式：私聊直接回（打分只作用于群聊）', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.5 });

    const { manager, bodies } = createManager();
    await handleInbound(
      createCtx({ scope: 'c2c', content: '好的' }),
      manager,
      config,
      logger,
      policy,
    );

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('好的');
  });

  it('scored 模式：私聊直接回（打分只作用于群聊）', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.5 });

    const { manager, bodies } = createManager();
    await handleInbound(
      createCtx({ scope: 'c2c', content: '好的' }),
      manager,
      config,
      logger,
      policy,
    );

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('好的');
  });

  it('mention 模式：沿用 SDK historyBuffer，不叠加自建缓冲', async () => {
    const config = createConfig({ replyMode: 'mention' });
    const policy = createReplyPolicy(config, logger);

    const { manager, bodies } = createManager();
    await handleInbound(
      createCtx({
        scope: 'group',
        content: '帮我查下明天的天气',
        wasMentioned: true,
        history: [{ senderId: 'user2', content: 'SDK 历史里的消息', timestamp: Date.now(), messageId: 'm0' }],
      }),
      manager,
      config,
      logger,
      policy,
    );

    const body = bodies[0] ?? '';
    expect(body).toContain('SDK 历史里的消息');
    expect(policy.buffer.size('group:group1')).toBe(0);
  });
});

/**
 * 并发合并批次：SDK 默认合并会把不同人的消息揉成一条、只留第一个人的署名，
 * 于是「A 说的话」被记成 B 说的。这里验证修复后每条消息各自带自己的署名。
 */
describe('handleInbound —— 并发合并批次', () => {
  const logger = createLogger();

  it('批次里每条消息各自带署名（不揉成一条）', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.5 });

    const { manager, bodies } = createManager();
    await handleInbound(
      createCtx({
        scope: 'group',
        content: '',
        merged: [
          { senderId: 'AAAA1111BBBB2222', senderName: '花宇睿', content: '废物', wasMentioned: false },
          { senderId: 'CCCC3333DDDD4444', senderName: 'Sayaki', content: '帮我查下明天的天气', wasMentioned: false },
        ],
      }),
      manager,
      config,
      logger,
      policy,
    );

    const body = bodies[0] ?? '';
    // 两条消息各自带自己的署名与短 id
    expect(body).toContain('[花宇睿 (AAAA1111…)] 废物');
    expect(body).toContain('[Sayaki (CCCC3333…)] 帮我查下明天的天气');
    // openid 不再整段出现在注入里
    expect(body).not.toContain('AAAA1111BBBB2222');
    expect(body).not.toContain('CCCC3333DDDD4444');
  });

  it('批次里没人值得接话 → 整批进缓冲，署名各自保留', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.5 });

    const { manager, bodies } = createManager();
    await handleInbound(
      createCtx({
        scope: 'group',
        content: '',
        merged: [
          { senderId: 'AAAA1111BBBB2222', senderName: '花宇睿', content: '废物', wasMentioned: false },
          { senderId: 'CCCC3333DDDD4444', senderName: 'Sayaki', content: '好的', wasMentioned: false },
        ],
      }),
      manager,
      config,
      logger,
      policy,
    );

    expect(bodies).toEqual([]);
    expect(policy.buffer.size('group:group1')).toBe(2);
    const entries = policy.buffer.peek('group:group1');
    expect(entries[0]).toMatchObject({ senderId: 'AAAA1111BBBB2222', senderName: '花宇睿' });
    expect(entries[1]).toMatchObject({ senderId: 'CCCC3333DDDD4444', senderName: 'Sayaki' });
  });
});

/**
 * 只有附件的消息（群里发张图）不该把 agent 叫起来。
 *
 * scorer.score 对空正文返回 undefined，那不是「打分器不可用」而是「没正文
 * 可打分」；早期实现把 undefined 当成未知放行，结果每张图片都会触发回复。
 * 但真 @ 了机器人的图片仍然是明确在叫它，必须放行。
 */
describe('handleInbound —— 只有附件的消息', () => {
  const logger = createLogger();
  const image = [{ content_type: 'image/png', filename: 'a.png', size: 10, url: 'https://example.invalid/a.png' }];

  it('仅图片、没 @ → 不唤醒 agent，但缓冲里留下附件记号', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.8 });

    const { manager, bodies } = createManager();
    await handleInbound(
      createCtx({ scope: 'group', content: '', attachments: image }),
      manager, config, logger, policy,
    );

    expect(bodies).toEqual([]);
    expect(policy.buffer.size('group:group1')).toBe(1);
    expect(policy.buffer.peek('group:group1')[0]?.content).toBe('[图片]');
  });

  it('仅图片但 @ 了机器人 → 照常唤醒', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.8 });

    const { manager, bodies } = createManager();
    await handleInbound(
      createCtx({ scope: 'group', content: '', attachments: image, wasMentioned: true }),
      manager, config, logger, policy,
    );

    expect(bodies).toHaveLength(1);
    expect(policy.buffer.size('group:group1')).toBe(0);
  });

  it('私聊发图 → 不经打分，直接回（打分只作用于群聊）', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.8 });

    const { manager, bodies } = createManager();
    await handleInbound(
      createCtx({ scope: 'c2c', content: '', attachments: image }),
      manager, config, logger, policy,
    );

    expect(bodies).toHaveLength(1);
  });
});
