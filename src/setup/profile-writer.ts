/**
 * profile 写入器 — 把配置 / 凭据写回**当前激活的** profile
 *
 * 首选宿主提供的 `ctx.configEditor`（@deepseek-ai/dsh-config-editor）：
 * 它直接写「当前激活 profile 的用户 patch」，保留 YAML 注释与 `!!js` 表达式，
 * 写完经 Loader 正常路径生效（HMR），**插件不需要自己猜 profile 目录**。
 * 这对链接安装（pnpm link / file: 依赖，插件真身在仓库目录而非 profile 的
 * node_modules 下）尤其重要 —— 那种布局下靠路径反推 profile 必然落空。
 *
 * 宿主没有该服务时（旧版本 / 精简部署），退回「自己找 profile 目录 +
 * 手写 patch」的旧路径。
 */
import type { Context } from '@deepseek-ai/cordis';
import { getProfileDir } from '../shared/index.ts';
import { updateProfileConfig, removeCredentialsFromProfile, persistCredentialsToProfile } from './persist.ts';
import type { Logger } from '../types.ts';
import type { SetupCredentials } from './persist.ts';

/** 宿主 configEditor 服务的最小接口 */
interface ConfigEditorLike {
  edit(
    entry: unknown,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>;
}

/** Loader entry 的最小投影 */
interface LoaderEntryLike {
  options: { id: string; config?: unknown };
  fiber?: unknown;
}

/** profile 写入器 */
export interface ProfileWriter {
  /** 已定位的 profile 目录（走 configEditor 时拿不到 → undefined） */
  readonly profileDir: string | undefined;
  /** 写入配置补丁（合并进 im-qqbot 行；凭据字段由 saveCredentials/removeCredentials 管） */
  updateConfig(patch: Record<string, unknown>): Promise<boolean>;
  /** 保存凭据（appId / appSecret） */
  saveCredentials(credentials: SetupCredentials): Promise<boolean>;
  /** 移除凭据字段（解绑） */
  removeCredentials(): Promise<boolean>;
}

/** 尽力读取宿主服务（缺失时返回 undefined，不阻断启动） */
function tryGetService<T>(ctx: Context, name: string): T | undefined {
  try {
    return ctx.get(name) as T | undefined;
  } catch {
    return undefined;
  }
}

/** 取本插件自己的 Loader entry（configEditor 只接受 profile 树里的行） */
function getOwnEntry(ctx: Context): LoaderEntryLike | undefined {
  const entry = (ctx.fiber as unknown as { entry?: LoaderEntryLike }).entry;
  return entry !== undefined && entry?.options?.id !== undefined ? entry : undefined;
}

/**
 * 依据宿主能力创建 profile 写入器。
 *
 * @param ctx - 插件 ctx（取 configEditor 服务与本插件的 Loader entry）
 * @param logger - 日志
 * @returns 写入器
 */
export function createProfileWriter(ctx: Context, logger: Logger): ProfileWriter {
  const entry = getOwnEntry(ctx);
  const editor = tryGetService<ConfigEditorLike>(ctx, 'configEditor');

  if (editor !== undefined && entry !== undefined) {
    logger.info('im-qqbot: 使用宿主 config-editor 写入 profile 配置');
    return {
      profileDir: undefined,
      async updateConfig(patch: Record<string, unknown>): Promise<boolean> {
        try {
          await editor.edit(entry, (current) => {
            const next: Record<string, unknown> = { ...current };
            for (const [key, value] of Object.entries(patch)) {
              // 凭据字段由绑定 / 解绑流程独占，配置面板不得覆盖
              if (key === 'appId' || key === 'appSecret') continue;
              next[key] = value;
            }
            return next;
          });
          return true;
        } catch (err) {
          logger.warn(`im-qqbot: 写入配置失败: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      },
      async saveCredentials(credentials: SetupCredentials): Promise<boolean> {
        try {
          await editor.edit(entry, (current) => ({
            ...current,
            appId: credentials.appId,
            appSecret: credentials.appSecret,
          }));
          return true;
        } catch (err) {
          logger.warn(`im-qqbot: 写入凭据失败: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      },
      async removeCredentials(): Promise<boolean> {
        try {
          await editor.edit(entry, (current) => {
            const next: Record<string, unknown> = { ...current };
            delete next.appId;
            delete next.appSecret;
            return next;
          });
          return true;
        } catch (err) {
          logger.warn(`im-qqbot: 移除凭据失败: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      },
    };
  }

  // 旧路径：自己找 profile 目录 + 手写 patch
  const profileDir = getProfileDir() ?? undefined;
  if (profileDir === undefined) {
    logger.warn('im-qqbot: 未定位到 profile 目录（宿主无 config-editor 时无法持久化配置）');
  }
  return {
    profileDir,
    async updateConfig(patch: Record<string, unknown>): Promise<boolean> {
      if (profileDir === undefined) return false;
      return updateProfileConfig(patch, profileDir, logger);
    },
    async saveCredentials(credentials: SetupCredentials): Promise<boolean> {
      if (profileDir === undefined) return false;
      return persistCredentialsToProfile(credentials, profileDir, logger);
    },
    async removeCredentials(): Promise<boolean> {
      if (profileDir === undefined) return false;
      return removeCredentialsFromProfile(profileDir, logger);
    },
  };
}
