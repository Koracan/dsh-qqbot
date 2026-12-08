/**
 * 扫码凭据落盘后的启动选择
 *
 * 扫码流程返回凭据后只有两条正确出路：
 * 1. 写入 profile patch 成功 → 触发宿主 HMR，新 fiber 以凭据重载（不在这里启动网关，
 *    否则旧 fiber 与新 fiber 会短暂各连一份 QQ 网关）；
 * 2. 写入失败 → 本 fiber 直接以**扫码拿到的凭据**启动网关，QQ 立刻可用，
 *    但重启后需要重新绑定。
 *
 * 这里把「哪种出路」的判断独立出来，是因为 0.2.2 起宿主会在 HMR 事务内重新
 * apply 插件：config-editor 会以 `HMR transactions cannot be nested` 拒绝写入，
 * 回退的直写 patch 又可能碰上 Windows 上瞬时 EPERM。写入失败本来是可恢复的
 * 分支，但曾经被 `if (persisted)` 当成成功（ProfileWriteResult 是对象，恒真），
 * 于是一直等一个永远不会到来的热重载——绑定页就此停在「正在重新加载连接」。
 */
import type { ImQQBotConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import type { ProfileWriter, ProfileWriteResult } from './profile-writer.ts';
import type { SetupCredentials } from './persist.ts';

/** 凭据落盘后的启动结果 */
export type CredentialStartOutcome =
  /** 已写入 profile：等宿主热重载接管 */
  | 'reloading'
  /** 未写入：本 fiber 已用扫码凭据启动网关 */
  | 'started'
  /** 未写入且本 fiber 启动网关也失败 */
  | 'failed';

/** 启动依赖（全部注入，便于在不启动真实网关的情况下测试） */
export interface CredentialStartDeps {
  /** profile 写入器（只用到凭据写入） */
  writer: Pick<ProfileWriter, 'saveCredentials'>;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  /** 本 fiber 的生效配置（凭据字段以扫码结果为准） */
  config: ImQQBotConfig;
  /** 启动网关前同步能力服务上的配置 */
  updateConfig(config: ImQQBotConfig): void;
  /** 用凭据启动网关 */
  startGateway(config: ImQQBotConfig): Promise<void>;
  /** 网关启动成功后的通知（绑定状态对外可见，供端内绑定页轮询收敛） */
  onStarted?(appId: string): void;
}

/**
 * 根据凭据落盘结果选择启动方式。
 *
 * @param credentials - 扫码得到的凭据
 * @param deps - 启动依赖
 * @returns 走了哪条出路
 */
export async function startWithScannedCredentials(
  credentials: SetupCredentials,
  deps: CredentialStartDeps,
): Promise<CredentialStartOutcome> {
  const saved: ProfileWriteResult = await deps.writer.saveCredentials(credentials);
  if (saved.ok) {
    // 写入 cordis.patch.yml 会触发 dsh 热更新，自动重新加载本插件。
    deps.logger.info('配置已保存，等待热更新重新加载...');
    return 'reloading';
  }

  // 注意：不写入 process.env —— resolveEnv 的 env 回退属于用户显式 export
  // 的配置语义，运行时写入会与解绑清理不对齐（解绑后 HMR 重载的新 fiber
  // 仍从 env 读到旧凭据，状态停留 bound）
  deps.logger.warn(
    `凭据未能持久化（${saved.error ?? '未知原因'}）—— 本次进程直接以扫码凭据启动网关，重启后需重新绑定`,
  );

  const resolved: ImQQBotConfig = {
    ...deps.config,
    appId: credentials.appId,
    appSecret: credentials.appSecret,
  };
  deps.updateConfig(resolved);
  try {
    await deps.startGateway(resolved);
  } catch (err) {
    deps.logger.error(`网关启动失败: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
  deps.onStarted?.(credentials.appId);
  return 'started';
}
