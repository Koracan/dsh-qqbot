import { describe, expect, it, vi } from 'vitest';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { faceTagResolver } from './face-tags.ts';
import type { Logger } from '../types.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function createCtx(content: string): MiddlewareContext {
  return { message: { content }, state: {} } as unknown as MiddlewareContext;
}

function faceTag(text: string): string {
  const ext = Buffer.from(JSON.stringify({ text }), 'utf8').toString('base64');
  return `<faceType=1,faceId="3",ext="${ext}">`;
}

describe('faceTagResolver', () => {
  it('把表情标签换成可读文本，再放行后面的中间件', async () => {
    const ctx = createCtx(`哈哈${faceTag('发呆')}`);
    const next = vi.fn(async () => {});

    await faceTagResolver({ logger: createLogger() })(ctx, next);

    expect(ctx.message.content).toBe('哈哈【表情: 发呆】');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('名字缺失的表情直接移除，不写占位符', async () => {
    const ctx = createCtx(`前的${faceTag('')}后的`);

    await faceTagResolver({ logger: createLogger() })(ctx, vi.fn(async () => {}));

    expect(ctx.message.content).toBe('前的后的');
  });

  it('debug 打开时记录被丢弃的标签', async () => {
    const logger = createLogger();
    const ctx = createCtx(faceTag(''));

    await faceTagResolver({ logger, debug: true })(ctx, vi.fn(async () => {}));

    expect(logger.debug).toHaveBeenCalledTimes(1);
  });

  it('debug 关闭时不记录正文片段', async () => {
    const logger = createLogger();
    const ctx = createCtx(faceTag(''));

    await faceTagResolver({ logger })(ctx, vi.fn(async () => {}));

    expect(logger.debug).not.toHaveBeenCalled();
  });

  it('没有表情标签时不动正文', async () => {
    const ctx = createCtx('普通文本 带 空格');

    await faceTagResolver({ logger: createLogger() })(ctx, vi.fn(async () => {}));

    expect(ctx.message.content).toBe('普通文本 带 空格');
  });
});

