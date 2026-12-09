/**
 * dsh-im-qqbot — QQ Bot IM channel plugin for deepseek-harness
 *
 * Cordis 插件入口。将 QQ 消息平台作为 dsh 的前端协议驱动。
 * 网关组装（中间件编排 + 事件 + 出站 + 生命周期）见 src/gateway/；
 * 凭据绑定编排（扫码状态机 + 端内绑定页路由）见 src/setup/。
 *
 * 工具归属（要求 2）：本入口**不注册任何工具**，只提供能力服务 `qqbot`。
 * 工具由子入口 `@tencent-connect/dsh-qqbot/tools` 在 agent-preset 的 scope 内注册，
 * 由用户的 preset 声明决定哪些会话能看到 QQ 工具。
 */
import type { Context } from '@deepseek-ai/cordis';
import { ConfigSchema, type ImQQBotConfig } from './config.ts';
import { bootstrapGateway } from './gateway/index.ts';
import type { DshAgentRegistry } from './session/index.ts';
import { resolveEnv } from './shared/index.ts';
import { createFileLogger, type FileLogger } from './shared/file-logger.ts';
import { QQBotServiceImpl } from './service/qqbot-service.ts';
import { ensureCredentials, registerBoundCredentialRoutes } from './setup/index.ts';
import { createProfileWriter } from './setup/profile-writer.ts';
import type { Logger } from './types.ts';

// ── Cordis 插件元数据 ──
export const name = 'im-qqbot';
export const inject = ['agents'];
export const Config = ConfigSchema;

export type { ImQQBotConfig } from './config.ts';

// ── 插件主体 ──
export async function apply(ctx: Context, config: ImQQBotConfig): Promise<void> {
  const agents = (ctx as unknown as Record<string, unknown>).agents as DshAgentRegistry;
  const hostLogger: Logger = ((ctx as unknown as Record<string, unknown>).logger as Logger) ?? console;

  // 日志落盘：dsh web 下宿主控制台不可回溯，掉线后无从查证。
  // 这里把 logger 整体包一层，网关/传输/特性模块的调用点不变，日志同时进文件。
  const logging = config.logging;
  const logger: FileLogger = createFileLogger(hostLogger, {
    file: logging?.file,
    maxBytes: (logging?.maxMB ?? 5) * 1024 * 1024,
    keep: logging?.keep ?? 2,
    debug: logging?.debug ?? false,
  });
  logger.info(`im-qqbot: 日志落盘 → ${logger.file}`);

  let appId = resolveEnv(config.appId, 'QQBOT_APPID');
  let appSecret = resolveEnv(config.appSecret, 'QQBOT_SECRET');

  // ── 提供 qqbot 能力服务 ──
  // 工具子入口（inject: ['qqbot']）依赖它；服务在这里就 provide，
  // 即使网关尚未就绪，preset 也能挂载（真正发送时网关已就绪）。
  const service = new QQBotServiceImpl({ ...config, appId: appId ?? '', appSecret: appSecret ?? '' }, logger);
  ctx.provide('qqbot', service);

  // ── profile 写入器（配置面板 / 扫码绑定落盘） ──
  // 首选宿主 config-editor（直接写当前激活 profile 的用户 patch）；
  // 没有该服务时退回「自己找 profile 目录 + 手写 patch」。
  const writer = createProfileWriter(ctx, logger);

  // ── 凭据缺失时唤起扫码绑定 ──
  if (!appId || !appSecret) {
    logger.info('凭据未配置，启动扫码绑定...');

    // 关键：不 await 扫码结果。boot 会等 Loader 树稳定（loader.await()），
    // 无限期等待用户扫码会阻塞 Host ready——Desktop 界面无法进入、
    // Web 的 URL 延迟输出。绑定编排（路由/呈现/生命周期）在
    // ensureCredentials 的同步阶段即完成，凭据就绪后由异步链接管。
    void ensureCredentials(ctx, { logger, config: { ...config } })
      .then(async (credentials): Promise<void> => {
        // null 包括：扫码取消、手动提交（已另行持久化）、流程失败
        if (!credentials) {
          logger.info('扫码绑定流程结束（未获取凭据或已手动配置）');
          return;
        }

        // 持久化到 profile：成功则等待热更新重载，失败则用凭据直接启动。
        // 注意：不写入 process.env——resolveEnv 的 env 回退属于用户显式
        // export 的配置语义，运行时写入会与解绑清理不对齐（解绑后 HMR
        // 重载的新 fiber 仍从 env 读到旧凭据，状态停留 bound）
        const persisted = await writer.saveCredentials(credentials);
        if (persisted.ok) {
          // 写入 cordis.patch.yml 会触发 dsh 热更新，自动重新加载本插件。
          logger.info('配置已保存，等待热更新重新加载...');
          return;
        }
        logger.warn(`凭据未能持久化（${persisted.error ?? '未知原因'}）—— 本次进程将使用环境变量凭据启动（重启后需重新绑定）`);
        // 本 fiber 已激活（ctx 有效），直接以凭据启动网关
        const resolved: ImQQBotConfig = {
          ...config,
          appId: credentials.appId,
          appSecret: credentials.appSecret,
        };
        service.updateConfig(resolved);
        void bootstrapGateway(ctx, agents, resolved, logger, service).catch((err: unknown) => {
          logger.error(`网关启动失败: ${err instanceof Error ? err.message : String(err)}`);
        });
      })
      .catch((err: unknown) => {
        // 全兜：unhandled rejection 会被宿主 fail-loud 判致命
        logger.error(`扫码绑定流程异常: ${err instanceof Error ? err.message : String(err)}`);
      });

    // apply 立即完成，插件 fiber 进入 ACTIVE，Host ready 不再被阻塞
    return;
  }

  // 已绑定：注册常驻路由（状态回显 + 手动编辑/更换凭据 + 配置编辑）
  registerBoundCredentialRoutes(ctx, logger, appId);

  const resolvedConfig: ImQQBotConfig = { ...config, appId, appSecret };
  service.updateConfig(resolvedConfig);

  await bootstrapGateway(ctx, agents, resolvedConfig, logger, service);
}
