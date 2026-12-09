import { describe, it, expect, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { createProfileWriter } from './profile-writer.ts';
import type { Logger } from '../types.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** 造一个带 configEditor / profileContext / fiber.entry 的假 ctx */
function createCtx(options: {
  withEditor?: boolean;
  withProfileContext?: boolean;
  entryId?: string;
}): {
  ctx: Context;
  edits: Array<{ entry: unknown; change: (c: Record<string, unknown>, i: Record<string, unknown>) => Record<string, unknown> }>;
} {
  const edits: Array<{ entry: unknown; change: (c: Record<string, unknown>, i: Record<string, unknown>) => Record<string, unknown> }> = [];
  const entry = { options: { id: options.entryId ?? 'im-qqbot', config: {} }, fiber: {} };
  const services = new Map<string, unknown>();
  if (options.withEditor !== false) {
    services.set('configEditor', {
      edit: async (e: unknown, change: (c: Record<string, unknown>, i: Record<string, unknown>) => Record<string, unknown>) => {
        edits.push({ entry: e, change });
      },
    });
  }
  if (options.withProfileContext) {
    services.set('profileContext', { dir: 'C:/profiles/web', name: 'web' });
  }
  const ctx = {
    get: (name: string) => services.get(name),
    fiber: { entry },
  } as unknown as Context;
  return { ctx, edits };
}

describe('createProfileWriter（config-editor 路径）', () => {
  it('配置写入：合并补丁并保留凭据字段', async () => {
    const { ctx, edits } = createCtx({ withEditor: true });
    const writer = createProfileWriter(ctx, createLogger());

    const ok = await writer.updateConfig({ replyMode: 'scored', autoReply: false });
    expect(ok).toBe(true);
    expect(edits).toHaveLength(1);

    const next = edits[0]?.change(
      { appId: '123', appSecret: 'sec', requireMention: true },
      { requireMention: true },
    );
    expect(next).toEqual({ appId: '123', appSecret: 'sec', requireMention: true, replyMode: 'scored', autoReply: false });
  });

  it('配置写入：面板不得覆盖凭据字段', async () => {
    const { ctx, edits } = createCtx({ withEditor: true });
    const writer = createProfileWriter(ctx, createLogger());

    await writer.updateConfig({ appId: 'hacked', appSecret: 'hacked' });
    const next = edits[0]?.change({ appId: '123', appSecret: 'sec' }, {});
    expect(next).toEqual({ appId: '123', appSecret: 'sec' });
  });

  it('保存凭据：写入 appId / appSecret', async () => {
    const { ctx, edits } = createCtx({ withEditor: true });
    const writer = createProfileWriter(ctx, createLogger());

    expect(await writer.saveCredentials({ appId: 'a', appSecret: 'b' })).toEqual({ ok: true });
    const next = edits[0]?.change({ preset: 'qqbot' }, {});
    expect(next).toEqual({ preset: 'qqbot', appId: 'a', appSecret: 'b' });
  });

  it('移除凭据：只删凭据字段，其余配置保留', async () => {
    const { ctx, edits } = createCtx({ withEditor: true });
    const writer = createProfileWriter(ctx, createLogger());

    expect(await writer.removeCredentials()).toBe(true);
    const next = edits[0]?.change({ appId: 'a', appSecret: 'b', preset: 'qqbot' }, {});
    expect(next).toEqual({ preset: 'qqbot' });
  });

  it('config-editor 写失败时回退到手写 patch 路径（找不到 profile → 失败）', async () => {
    const { ctx } = createCtx({ withEditor: true });
    (ctx.get('configEditor') as { edit: unknown }).edit = async () => {
      throw new Error('boom');
    };
    const writer = createProfileWriter(ctx, createLogger());
    // 找不到 profile 目录时两条路径都失败 → 返回 false（而不是抛错）
    expect(await writer.updateConfig({ replyMode: 'all' })).toBe(false);
  });

  it('宿主无 config-editor 时退回手写 patch 路径', async () => {
    const { ctx } = createCtx({ withEditor: false, withProfileContext: true });
    const writer = createProfileWriter(ctx, createLogger());
    // 宿主给了 profileContext.dir → 走手写路径（该目录不存在 → 写失败但不影响调用方）
    expect(writer.profileDir).toBe('C:/profiles/web');
  });
});
