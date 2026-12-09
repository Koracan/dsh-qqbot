import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createImageInjector, type ImageAttachmentStoreLike } from './image-context.ts';
import type { Logger } from '../types.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** 最小的合法 PNG 头（sniffImageMediaType 只看魔数） */
const PNG_HEAD = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
/** 最小的 GIF 头 */
const GIF_HEAD = Buffer.from('GIF89a0000000000', 'latin1');
/** BMP 头：格式合法但宿主附件服务不收 */
const BMP_HEAD = Buffer.from('424d0000000000000000', 'hex');

let dir = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qqbot-image-context-'));
  await writeFile(join(dir, 'a.png'), PNG_HEAD);
  await writeFile(join(dir, 'b.gif'), GIF_HEAD);
  await writeFile(join(dir, 'c.bmp'), BMP_HEAD);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 记录 saveImage 调用的假附件服务 */
function createStore(): ImageAttachmentStoreLike & { calls: Array<{ mediaType: string; name?: string }> } {
  const calls: Array<{ mediaType: string; name?: string }> = [];
  return {
    calls,
    async saveImage(input) {
      calls.push({ mediaType: input.mediaType, ...(input.name === undefined ? {} : { name: input.name }) });
      return { id: `att-${calls.length}` } as never;
    },
  };
}

describe('createImageInjector', () => {
  it('把本地图片落库成附件引用，按真实格式判定 mediaType', async () => {
    const store = createStore();
    const injector = createImageInjector({ resolveStore: () => store, logger: createLogger() });

    const refs = await injector.inject([join(dir, 'a.png'), join(dir, 'b.gif')]);

    expect(refs).toHaveLength(2);
    expect(store.calls.map((call) => call.mediaType)).toEqual(['image/png', 'image/gif']);
    expect(store.calls[0]?.name).toBe('a.png');
  });

  it('跳过不存在的文件与不支持的格式（bmp）', async () => {
    const store = createStore();
    const injector = createImageInjector({ resolveStore: () => store, logger: createLogger() });

    const refs = await injector.inject([join(dir, 'missing.png'), join(dir, 'c.bmp'), join(dir, 'a.png')]);

    expect(refs).toHaveLength(1);
    expect(store.calls).toHaveLength(1);
  });

  it('同一路径复用已落库的引用（转发/引用同一张图不重复存）', async () => {
    const store = createStore();
    const injector = createImageInjector({ resolveStore: () => store, logger: createLogger() });
    const path = join(dir, 'a.png');

    const first = await injector.inject([path]);
    const second = await injector.inject([path, path]);

    expect(first).toEqual(second);
    expect(store.calls).toHaveLength(1);
  });

  it('超过单轮上限时只注入最新的图片', async () => {
    const store = createStore();
    const injector = createImageInjector({ resolveStore: () => store, logger: createLogger(), maxImages: 1 });

    const refs = await injector.inject([join(dir, 'a.png'), join(dir, 'b.gif')]);

    expect(refs).toHaveLength(1);
    expect(store.calls.map((call) => call.name)).toEqual(['b.gif']);
  });

  it('超出字节上限的图片跳过', async () => {
    const store = createStore();
    const injector = createImageInjector({ resolveStore: () => store, logger: createLogger(), maxBytes: 4 });

    expect(await injector.inject([join(dir, 'a.png')])).toEqual([]);
    expect(store.calls).toEqual([]);
  });

  it('attachments 服务缺失 → 空结果，不抛', async () => {
    const injector = createImageInjector({ resolveStore: () => undefined, logger: createLogger() });
    expect(await injector.inject([join(dir, 'a.png')])).toEqual([]);
  });

  it('saveImage 失败只跳过该张', async () => {
    const logger = createLogger();
    const store: ImageAttachmentStoreLike = {
      async saveImage() { throw new Error('boom'); },
    };
    const injector = createImageInjector({ resolveStore: () => store, logger });

    expect(await injector.inject([join(dir, 'a.png')])).toEqual([]);
    expect(logger.warn).toHaveBeenCalled();
  });
});

