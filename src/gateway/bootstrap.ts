/**
 * 网关组装 — 创建 bot、编排中间件、注册事件、出站、生命周期
 *
 * 将 QQ 消息平台作为 dsh 前端协议驱动：入站消息 → handleInbound → dsh agent，
 * dsh session/event → createOutboundHandler → QQ 出站。
 */
import type { Context } from '@deepseek-ai/cordis';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import type { GatewayDisconnect, InteractionEvent, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { SessionManager, type DshAgentRegistry } from '../session/index.ts';
import { handleInbound, createOutboundHandler, createTurnTracker } from '../transport/index.ts';
import type { InboundImageVision } from '../transport/inbound.ts';
import { QqInputRegistry, inputOriginTtlMs } from '../transport/qq-input-origin.ts';
import { parseStreamFrame } from '../transport/events.ts';
import { ReplyLimiter } from '../transport/reply-limiter.ts';
import { cacheMsgId, cacheEventId } from '../transport/msgid-cache.ts';
import { resolveReplyTarget, sendResolvedMarkdown, sendWithPassiveFallback } from '../transport/reply-target.ts';
import { ProactiveQuota } from '../transport/proactive-quota.ts';
import type { ToolsRegistryLike } from '../transport/tool-presenter.ts';
import type { QQBotSender } from '../transport/outbound-buffer.ts';
import { QuestionChannel, type QuestionChannelHost } from '../features/question-channel.ts';
import { ApprovalChannel, type ApprovalChannelContext } from '../features/approval-channel.ts';
import { createReplyPolicy } from '../features/reply-policy.ts';
import { conversationKey } from '../features/conversation-buffer.ts';
import { decodeButtonData } from '../features/button-utils.ts';
import { buildUserAgent } from '../shared/index.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { ChatScope, Logger } from '../types.ts';
import { AccountAccessService } from '../runtime/account-service.ts';
import { registerAccountRoutes } from '../runtime/account-routes.ts';
import { createConfigRpcHandler } from '../runtime/config-routes.ts';
import { createModelOptionsProvider } from '../runtime/model-options.ts';
import { registerPluginRpc } from '../rpc-carrier.ts';
import { CONFIG_RPC_ENDPOINT } from '../shared/rpc-protocol.ts';
import { describeCommands } from '../commands/index.ts';
import type { QQBotServiceImpl } from '../service/qqbot-service.ts';
import type { MediaSenderLike } from '../media/send-media.ts';
import { setupMiddlewares } from './middleware-setup.ts';
import { startMediaCleanup } from '../media/media-cleaner.ts';
import { ensureVisionInputModal } from '../media/vision-tool.ts';
import { createImageInjector, type ImageAttachmentStoreLike } from '../media/image-context.ts';
import { DeliverablesDeliverer } from '../transport/deliverables.ts';

/**
 * 尽力读取宿主服务（缺失时返回 undefined，不阻断启动）。
 */
function tryGetService<T>(ctx: Context, name: string): T | undefined {
  try {
    return ctx.get(name) as T | undefined;
  } catch {
    return undefined;
  }
}

/**
 * interaction 统一分发器：按 button_data 的顶层 `t` 判别字段，路由到对应
 * channel（question / approval）。QQ 只有一个 interaction 入口，集中路由
 * 避免多通道各自 try 导致误判。
 */
function dispatchInteraction(event: InteractionEvent, manager: SessionManager): boolean {
  const raw = event.data?.resolved?.button_data;
  if (!raw) return false;
  const button = decodeButtonData(raw);
  if (!button) return false;
  if (button.t === 'question') return manager.questionChannel?.handleInteraction(event) ?? false;
  if (button.t === 'approval') return manager.approvalChannel?.handleInteraction(event) ?? false;
  return false;
}

export async function bootstrapGateway(
  ctx: Context,
  agents: DshAgentRegistry,
  config: ImQQBotConfig,
  logger: Logger,
  service: QQBotServiceImpl,
): Promise<void> {
  const manager = new SessionManager(ctx, agents, config, logger);

  manager.accountAccess = new AccountAccessService(config, logger);
  registerAccountRoutes(ctx, manager.accountAccess, () => describeCommands({manager, config, logger}));

  // ── 配置端点（config.get/set + 命令清单 + 模型候选）──
  // 命令清单需要 manager，所以由这里注册（setup/index.ts 的注释即此约定）。
  // 未绑定态的预读端点由 ensureCredentials 注册（boundAppId 为 null）；
  // 已绑定 fiber 必须自己再注册一次，否则设置页会因端点缺失收到 404，
  // 显示「插件未启用或当前版本不支持端内配置」。
  registerPluginRpc(ctx, CONFIG_RPC_ENDPOINT, createConfigRpcHandler(logger, {
    currentConfig: () => config as unknown as Record<string, unknown>,
    boundAppId: () => config.appId,
    commands: () => describeCommands({ manager, config, logger }),
    modelOptions: createModelOptionsProvider(ctx, logger),
  }));
  // ── 回合归属：入站登记 + 回合跟踪，出站/提问/审批/发文件共享同一投递目标解析 ──
  const qqInputs = new QqInputRegistry({ ttlMs: inputOriginTtlMs(config.processingTimeoutMs) });
  const turnTracker = createTurnTracker(manager, config, logger, qqInputs);

  // ── 初始化 QQ Bot SDK ──
  const userAgent = buildUserAgent();
  const bot = new QQBot({
    appId: config.appId,
    appSecret: config.appSecret,
    transport: 'websocket',
    baseUrl: process.env.QQBOT_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
    tokenBaseUrl: process.env.QQBOT_TOKEN_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
    userAgent,
    logger,
  } as ConstructorParameters<typeof QQBot>[0]);
  logger.info(`QQBot SDK initialized (UA: ${userAgent})`);

  // ── 中间件链 ──
  setupMiddlewares(bot, config, manager, logger);

  // ── 回复策略（粒度 + 会话累积缓冲 + 本地打分器） ──
  const policy = createReplyPolicy(config, logger);
  logger.info(`im-qqbot: 回复粒度 = ${policy.mode}`);

  // ── 入站图片注入：模型声明 image 输入时，把下载下来的图片作为图片块注入上下文 ──
  // attachments 服务惰性取用（宿主可能晚于本插件就绪）；落库失败只降级为本地路径提示。
  const imageInjector = createImageInjector({
    resolveStore: () => tryGetService<ImageAttachmentStoreLike>(ctx, 'attachments'),
    logger,
    maxBytes: config.vision.maxBytes,
  });
  const inboundVision: InboundImageVision = {
    acceptsImages: (scope, peerId) => manager.supportsImageInput(scope, peerId),
    inject: (paths) => imageInjector.inject(paths),
  };

  // ── 入站：经过中间件链后的消息交给 dsh agent ──
  bot.on('message', async (mCtx: MiddlewareContext) => {
    const msg = mCtx.message;
    // 记录最近 msgId，供无上下文的出站发送（文件发送显式 target、主动推送等）获取被动回复目标
    cacheMsgId(mCtx.replyTarget.scope, mCtx.replyTarget.targetId, mCtx.replyTarget.msgId);
    if (config.debug) {
      logger.debug(`← message (post-middleware): ${JSON.stringify(msg, null, 2).slice(0, 500)}`);
    }
    await handleInbound(mCtx, manager, config, logger, policy, qqInputs, inboundVision);
  });

  // ── 出站：dsh session/event → QQ 消息 ──
  // 获取 tools 服务（工具结果结构化展示），可选
  let toolsRegistry: ToolsRegistryLike | undefined;
  try {
    toolsRegistry = ctx.get('tools') as ToolsRegistryLike | undefined;
  } catch {
    toolsRegistry = undefined;
  }

  // 发送适配器：将 QQBot 实例适配为 QQBotSender（openStream 参数形态不同）。
  // sendMarkdown 统一做被动回复限额管控：同一 msgId 超限/过期时降级主动推送；
  // 平台仍拒绝（msg_id 过期等）时再降级一次主动推送重发，保证消息送达。
  const replyLimiter = new ReplyLimiter({ limit: 4 });
  // 主动消息额度账本（QQ 开放平台：给同一个群每月 4 条）—— 被动回复超窗时的兜底很贵，
  // 记账是为了不悄悄烧光配额、也不发注定失败的请求。
  const proactiveQuota = new ProactiveQuota();
  const sender: QQBotSender = {
    sendMarkdown: (target, content, opts) => {
      const resolved = resolveReplyTarget(target, replyLimiter, true);
      return sendResolvedMarkdown(bot, resolved, content, opts, logger, proactiveQuota).then((result) => {
        // 记录机器人的发言：追问判定（回合状态）与「引用的是机器人」识别都依赖它。
        // 只记成功送达的 —— 发送失败不算说过话。
        if (target.scope === 'group') {
          policy.dialog.noteBotReply(conversationKey('group', target.targetId), content);
        }
        return result;
      });
    },
    openStream: (target) => bot.openStream({
      target: {
        scope: target.scope,
        targetId: target.targetId,
        msgId: target.msgId as string,
      },
    }),
  };

  // ── 附件发送适配器（qqbot_send_file 工具与交付物投递共用） ──
  // 包装 bot：让文件发送也走 msgId 兜底 + 被动回复限额管控。
  // 注意：SDK 文件发送暂不支持 event_id，故 allowEvent=false，跳过 event 候选。
  // 平台拒绝被动回复（msg_id 过期等）时降级为主动推送重发一次。
  const mediaSender: MediaSenderLike = {
    sendImage: (target, source) => sendWithPassiveFallback(
      (t) => bot.sendImage(t, source),
      resolveReplyTarget(target, replyLimiter, false),
      logger,
      proactiveQuota,
    ),
    sendVideo: (target, source) => sendWithPassiveFallback(
      (t) => bot.sendVideo(t, source),
      resolveReplyTarget(target, replyLimiter, false),
      logger,
      proactiveQuota,
    ),
    sendVoice: (target, source) => sendWithPassiveFallback(
      (t) => bot.sendVoice(t, source),
      resolveReplyTarget(target, replyLimiter, false),
      logger,
      proactiveQuota,
    ),
    sendFile: (target, source, opts) => sendWithPassiveFallback(
      (t) => bot.sendFile(t, source, opts),
      resolveReplyTarget(target, replyLimiter, false),
      logger,
      proactiveQuota,
    ),
  };

  // 交付物投递：present 声明的文件在轮末发送到当前会话（outbound 路由触发）
  const deliverablesDeliverer = new DeliverablesDeliverer(sender, mediaSender, config, logger);

  const outbound = createOutboundHandler(
    manager, sender, config, logger, toolsRegistry, deliverablesDeliverer, turnTracker,
  );
  // session/event 按会话作用域派发。根作用域监听不带 global 收不到
  // 桌面恢复出来的 agent，主动回合的 user/message 会直接丢。
  // 全局监听下非 QQ 会话在 TurnTracker.begin 即被过滤，不进入回合状态表。
  (ctx as unknown as { on(event: string, handler: (...args: unknown[]) => void, options?: { global?: boolean }): void })
    .on('session/event', outbound.routeSessionEvent as (...args: unknown[]) => void, { global: true });

  // ── 出站流式：agent/assistant-stream → 流式帧路由 ──
  // 实时流式走瞬态 agent/assistant-stream（chunk 不进 session log）。
  // 该事件按 agent 作用域派发，根作用域监听器不带 global 会被过滤（同
  // approval/request），帧到达后自行按 agent.id 路由，非 QQ 会话在 router 内忽略。
  (ctx as unknown as { on(event: string, handler: (...args: unknown[]) => void, options?: { global?: boolean }): void })
    .on('agent/assistant-stream', (payload: unknown) => {
      const parsed = parseStreamFrame(payload);
      if (parsed !== undefined) outbound.routeStreamFrame(parsed.agentId, parsed.delta);
    }, { global: true });

  // ── 问答通道（ask_user_question → QQ 文本 + 按钮） ──
  const questionChannel = new QuestionChannel(manager, sender, config, logger, turnTracker);
  manager.questionChannel = questionChannel;
  // QuestionChannelHost 是只取 ctx.on 的结构化投影；真实 ctx 在这里按同一形状传入
  questionChannel.install(ctx as unknown as QuestionChannelHost);

  // ── 审批通道（approval/request → QQ 两按钮审批） ──
  const approvalChannel = new ApprovalChannel(manager, sender, config, logger, turnTracker);
  manager.approvalChannel = approvalChannel;
  approvalChannel.install(ctx as unknown as ApprovalChannelContext);

  // ── 按钮点击回调（interaction）：统一分发到问答/审批通道 ──
  bot.on('interaction', async (_iCtx: unknown, event: InteractionEvent) => {
    // scope/targetId 推导对齐消息事件（inbound.ts）：按 scene 判定类型，群用 group_openid，私聊用 user_openid
    const scope: ChatScope = event.scene === 'group' ? 'group' : 'c2c';
    const targetId = scope === 'group' ? (event.group_openid ?? event.user_openid) : event.user_openid;
    // 记录互动事件 id，作为后续被动回复候选（event_id）
    cacheEventId(scope, targetId, event.id);

    const matched = dispatchInteraction(event, manager);
    await bot.acknowledgeInteraction(event.id, matched ? 0 : 3).catch(() => {});
  });

  bot.on('error', (err: unknown) => {
    logger.error(`bot error: ${err instanceof Error ? err.message : String(err)}`);
  });

  // 掉线可观测：willReconnect=false 表示不会再重连（随后 bot.start() 的 Promise 会失败）。
  // disconnected 事件为 SDK 1.0.5+ 新增：旧版 handlers 表缺该键，bot.on 会抛
  // TypeError（profiles 增量安装可能残留旧版 SDK）——降级为跳过监听而非崩溃
  try {
    bot.on('disconnected', (event: GatewayDisconnect) => {
      const detail = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ''}`;
      if (event.willReconnect) {
        logger.warn(`Bot disconnected (${detail}), reconnecting...`);
      } else {
        logger.error(`Bot disconnected permanently (${detail}), giving up`);
      }
    });
  } catch (err) {
    logger.warn(`qqbot-nodejs SDK 不支持 disconnected 事件（请升级 @tencent-connect/qqbot-nodejs 至 1.0.5+）: ${err instanceof Error ? err.message : String(err)}`);
  }

  bot.on('ready', () => {
    // 走 logger（而非裸 console）才能落盘：该行是判断「bot 何时真正上线」的关键锚点
    logger.info(`Bot ready! appId=${config.appId}`);
  });

  // ── 富媒体过期清理 ──
  if (config.media.enabled) {
    startMediaCleanup(ctx, config.media.ttlHours, logger);
  }

  // ── 视觉模型 input 模态兜底（宿主 settings.yaml 写盘，属宿主配置而非 preset） ──
  ensureVisionInputModal(config.vision, logger);

  // ── 把发送能力挂到 qqbot 服务上（工具子入口据此发送消息/文件） ──
  service.attach({
    textSender: sender,
    mediaSender,
    manager,
    // llm / attachments 惰性取用：它们可能晚于本插件加载
    resolveService: (name) => tryGetService(ctx, name),
  });
  logger.info('im-qqbot: qqbot 服务已就绪（发送通道已挂载）');

  // ── 生命周期 ──
  (ctx as unknown as { effect(fn: () => (() => Promise<void>) | void, name?: string): void })
    .effect(() => {
      logger.info(`Starting bot (appId=${config.appId})`);
      bot.start().catch((err: unknown) => {
        logger.error(`Bot start failed: ${err instanceof Error ? err.message : String(err)}`);
      });

      return async () => {
        logger.info('Shutting down');
        await manager.disposeAll();
        bot.stop();
      };
    }, 'im-qqbot.lifecycle');
}
