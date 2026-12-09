import { describe, expect, it, vi } from 'vitest';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { handleInbound, type InboundImageVision } from './inbound.ts';
import { createReplyPolicy } from '../features/reply-policy.ts';
import { createValueScorer } from '../features/value-scorer.ts';
import { getHistoryStore, historyGroupKey } from '../features/history-store.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { SessionManager, SessionRecord } from '../session/index.ts';
import type { Logger } from '../types.ts';

type ContentBlockLike = { type: string; text?: string; attachment?: unknown };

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
    media: { enabled: true, maxMB: 200, ttlHours: 24 },
    vision: { enabled: false, provider: '', model: '', defaultPrompt: '', maxBytes: 1, maxTokens: 1, timeoutMs: 1 },
    sendFile: { restrictPaths: true, extraRoots: [] },
    scorer: { enabled: false, threshold: 0.5, minConfidence: 0.5, modelDir: '', samplesFile: '', maxEmbedChars: 500 },
    ...overrides,
  } as unknown as ImQQBotConfig;
}

interface AttachmentLike { content_type: string; filename: string; size: number; url: string }

function image(filename: string): AttachmentLike {
  return { content_type: 'image/png', filename, size: 10, url: `https://example.invalid/${filename}` };
}

interface CtxOptions {
  scope: 'group' | 'c2c';
  content: string;
  wasMentioned?: boolean;
  attachments?: AttachmentLike[];
  downloaded?: Array<{ filename: string; contentType: 'image' | 'video' | 'file'; localPath: string }>;
  quote?: { text?: string; attachments?: Array<{ contentType?: string; filename?: string; url?: string }> };
  downloadedQuote?: Array<{ filename: string; contentType: 'image' | 'video' | 'file'; localPath: string }>;
  history?: Array<{ senderId: string; content: string; timestamp: number; messageId: string }>;
}

function createCtx(options: CtxOptions): MiddlewareContext {
  const isGroup = options.scope === 'group';
  return {
    message: {
      kind: options.scope,
      senderId: 'user1',
      senderName: '小明',
      content: options.content,
      messageId: 'msg-1',
      timestamp: new Date().toISOString(),
      rawEventType: isGroup ? 'GROUP_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE',
      ...(isGroup ? { groupOpenid: 'group1' } : {}),
      attachments: options.attachments ?? [],
    },
    state: {
      mention: { wasMentioned: options.wasMentioned ?? false },
      ...(options.downloaded !== undefined ? { downloadedFiles: options.downloaded } : {}),
      ...(options.quote !== undefined ? { quote: options.quote } : {}),
      ...(options.downloadedQuote !== undefined ? { downloadedQuoteFiles: options.downloadedQuote } : {}),
      ...(options.history !== undefined ? { history: options.history } : {}),
    },
    bot: { sendMarkdown: vi.fn(async () => {}) },
  } as unknown as MiddlewareContext;
}

function createManager(): { manager: SessionManager; messages: ContentBlockLike[][] } {
  const messages: ContentBlockLike[][] = [];
  const record = {
    replyTarget: { scope: 'group', targetId: 'group1', msgId: 'msg-1' },
    agent: {
      followup: vi.fn((message: { content: ContentBlockLike[] }) => { messages.push(message.content); }),
      whenIdle: vi.fn(async () => {}),
    },
  } as unknown as SessionRecord;
  const manager = { getOrCreate: vi.fn(async () => record) } as unknown as SessionManager;
  return { manager, messages };
}

/** 假图片注入：记下被注入的路径，返回可辨认的引用 */
function createVision(accepts: boolean): InboundImageVision & { injected: string[][] } {
  const injected: string[][] = [];
  return {
    injected,
    async acceptsImages() { return accepts; },
    async inject(paths) {
      injected.push([...paths]);
      return paths.map((path) => ({ id: `ref:${path}` }) as never);
    },
  };
}

function imageRefs(content: ContentBlockLike[]): unknown[] {
  return content.filter((block) => block.type === 'image').map((block) => block.attachment);
}

describe('handleInbound —— 图片注入上下文', () => {
  const logger = createLogger();

  it('模型支持图片：当前消息的图片作为图片块附在正文之后', async () => {
    const config = createConfig({ replyMode: 'mention' });
    const policy = createReplyPolicy(config, logger);
    const { manager, messages } = createManager();
    const vision = createVision(true);

    await handleInbound(
      createCtx({
        scope: 'group',
        content: '这是什么',
        wasMentioned: true,
        attachments: [image('a.png')],
        downloaded: [{ filename: 'a.png', contentType: 'image', localPath: '/media/a.png' }],
      }),
      manager, config, logger, policy, undefined, vision,
    );

    expect(messages).toHaveLength(1);
    const content = messages[0] ?? [];
    expect(content[0]?.type).toBe('text');
    expect(content[0]?.text).toContain('[图片]');
    expect(imageRefs(content)).toEqual([{ id: 'ref:/media/a.png' }]);
    expect(vision.injected).toEqual([['/media/a.png']]);
  });

  it('模型不支持图片：只保留本地路径提示，不注入图片块', async () => {
    const config = createConfig({ replyMode: 'mention' });
    const policy = createReplyPolicy(config, logger);
    const { manager, messages } = createManager();
    const vision = createVision(false);

    await handleInbound(
      createCtx({
        scope: 'group',
        content: '这是什么',
        wasMentioned: true,
        attachments: [image('a.png')],
        downloaded: [{ filename: 'a.png', contentType: 'image', localPath: '/media/a.png' }],
      }),
      manager, config, logger, policy, undefined, vision,
    );

    const content = messages[0] ?? [];
    expect(imageRefs(content)).toEqual([]);
    expect(content[0]?.text).toContain('Image: /media/a.png');
    expect(vision.injected).toEqual([]);
  });

  it('没有注入能力（vision 缺省）时行为不变', async () => {
    const config = createConfig({ replyMode: 'mention' });
    const policy = createReplyPolicy(config, logger);
    const { manager, messages } = createManager();

    await handleInbound(
      createCtx({
        scope: 'group',
        content: '这是什么',
        wasMentioned: true,
        attachments: [image('a.png')],
        downloaded: [{ filename: 'a.png', contentType: 'image', localPath: '/media/a.png' }],
      }),
      manager, config, logger, policy,
    );

    expect(imageRefs(messages[0] ?? [])).toEqual([]);
  });

  it('自建缓冲：被跳过消息里的图在下次唤醒时一起注入', async () => {
    const config = createConfig({ replyMode: 'scored' });
    const policy = createReplyPolicy(config, logger);
    policy.scorer = createValueScorer({ enabled: false, threshold: 0.8 });
    const { manager, messages } = createManager();
    const vision = createVision(true);

    // 只有一张图、没 @ → 不值得接话，进缓冲（图片路径一并留住）
    await handleInbound(
      createCtx({
        scope: 'group',
        content: '',
        attachments: [image('a.png')],
        downloaded: [{ filename: 'a.png', contentType: 'image', localPath: '/media/a.png' }],
      }),
      manager, config, logger, policy, undefined, vision,
    );
    expect(messages).toEqual([]);
    expect(policy.buffer.peek('group:group1')[0]?.images).toEqual(['/media/a.png']);

    // 下一条值得接话 → 历史里的那张图也要注入
    await handleInbound(
      createCtx({ scope: 'group', content: '帮我看看刚才那张图', wasMentioned: true }),
      manager, config, logger, policy, undefined, vision,
    );

    const content = messages[0] ?? [];
    expect(content[0]?.text).toContain('[Chat history begins]');
    expect(content[0]?.text).toContain('[图片]');
    expect(imageRefs(content)).toEqual([{ id: 'ref:/media/a.png' }]);
  });

  it('mention 模式：SDK 历史里的图片也按 messageId 取回来注入', async () => {
    const config = createConfig({ replyMode: 'mention' });
    const policy = createReplyPolicy(config, logger);
    const { manager, messages } = createManager();
    const vision = createVision(true);
    const groupKey = historyGroupKey('app', 'group1');
    getHistoryStore().attachMedia(groupKey, 'm0', ['/media/history.png']);

    await handleInbound(
      createCtx({
        scope: 'group',
        content: '这张图是什么',
        wasMentioned: true,
        history: [{ senderId: 'user2', content: '', timestamp: Date.now(), messageId: 'm0' }],
      }),
      manager, config, logger, policy, undefined, vision,
    );

    const content = messages[0] ?? [];
    expect(content[0]?.text).toContain('[图片]');
    expect(imageRefs(content)).toEqual([{ id: 'ref:/media/history.png' }]);
  });

  it('引用消息里的图排在当前消息之前，同一张图只注入一次', async () => {
    const config = createConfig({ replyMode: 'mention' });
    const policy = createReplyPolicy(config, logger);
    const { manager, messages } = createManager();
    const vision = createVision(true);

    await handleInbound(
      createCtx({
        scope: 'group',
        content: '这图哪来的',
        wasMentioned: true,
        quote: { text: '看这个', attachments: [{ contentType: 'image/png', filename: 'q.png', url: 'https://example.invalid/q.png' }] },
        downloadedQuote: [{ filename: 'q.png', contentType: 'image', localPath: '/media/q.png' }],
        attachments: [image('a.png')],
        downloaded: [{ filename: 'a.png', contentType: 'image', localPath: '/media/q.png' }],
      }),
      manager, config, logger, policy, undefined, vision,
    );

    // 引用与当前消息指向同一张图：去重后只注入一次
    expect(vision.injected).toEqual([['/media/q.png']]);
    expect(imageRefs(messages[0] ?? [])).toEqual([{ id: 'ref:/media/q.png' }]);
  });

  it('引用原文里的表情标签也解析成可读文本', async () => {
    const config = createConfig({ replyMode: 'mention' });
    const policy = createReplyPolicy(config, logger);
    const { manager, messages } = createManager();
    const ext = Buffer.from(JSON.stringify({ text: '发呆' }), 'utf8').toString('base64');

    await handleInbound(
      createCtx({
        scope: 'group',
        content: '哈哈',
        wasMentioned: true,
        quote: { text: `前面的话<faceType=1,faceId="3",ext="${ext}">` },
      }),
      manager, config, logger, policy,
    );

    const body = messages[0]?.[0]?.text ?? '';
    expect(body).toContain('【表情: 发呆】');
    expect(body).not.toContain('<faceType=');
  });
});
