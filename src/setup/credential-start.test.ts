import { describe, expect, it, vi } from 'vitest';
import { startWithScannedCredentials } from './credential-start.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { ProfileWriteResult } from './profile-writer.ts';

/** 最小生效配置（凭据字段留空 = 未绑定 fiber） */
const config = { appId: '', appSecret: '' } as ImQQBotConfig;

function createLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function createDeps(save: ProfileWriteResult, startGateway = vi.fn(async () => {})) {
  const logger = createLogger();
  const updateConfig = vi.fn();
  const onStarted = vi.fn();
  return {
    logger,
    updateConfig,
    startGateway,
    onStarted,
    deps: {
      writer: { saveCredentials: async () => save },
      logger,
      config,
      updateConfig,
      startGateway,
      onStarted,
    },
  };
}

/**
 * 回归：ProfileWriteResult 是对象，`if (persisted)` 恒真 —— 落盘失败曾被当成
 * 成功，只打「配置已保存，等待热更新重新加载...」然后返回，永远等不到热重载，
 * 端内绑定页停在「凭据已保存，正在重新加载连接」。
 */
describe('startWithScannedCredentials', () => {
  it('落盘失败：用扫码凭据在本进程启动网关，并对外报告已绑定', async () => {
    const { deps, logger, updateConfig, startGateway, onStarted } = createDeps({
      ok: false,
      error: 'config-editor 写入凭据失败：HMR transactions cannot be nested',
    });

    const outcome = await startWithScannedCredentials({ appId: '123', appSecret: 'sec' }, deps);

    expect(outcome).toBe('started');
    expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({ appId: '123', appSecret: 'sec' }));
    expect(startGateway).toHaveBeenCalledTimes(1);
    expect(startGateway).toHaveBeenCalledWith(expect.objectContaining({ appId: '123', appSecret: 'sec' }));
    expect(onStarted).toHaveBeenCalledWith('123');
    // 既不能宣称「已保存」，也要把失败原因留痕
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('配置已保存'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('HMR transactions cannot be nested'));
  });

  it('落盘成功：交给宿主热重载，本 fiber 不再起第二份网关', async () => {
    const { deps, logger, startGateway, onStarted } = createDeps({ ok: true });

    const outcome = await startWithScannedCredentials({ appId: '123', appSecret: 'sec' }, deps);

    expect(outcome).toBe('reloading');
    expect(startGateway).not.toHaveBeenCalled();
    expect(onStarted).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('配置已保存'));
  });

  it('落盘失败且本 fiber 启动网关也失败：报 failed，不谎报已绑定', async () => {
    const startGateway = vi.fn(async () => {
      throw new Error('appid invalid');
    });
    const { deps, logger, onStarted } = createDeps({ ok: false, error: 'EPERM' }, startGateway);

    const outcome = await startWithScannedCredentials({ appId: '123', appSecret: 'sec' }, deps);

    expect(outcome).toBe('failed');
    expect(onStarted).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('appid invalid'));
  });
});
