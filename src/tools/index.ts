/**
 * 工具子入口 — `@tencent-connect/dsh-qqbot/tools`
 *
 * 用途（要求 2）：把 QQ 通道的工具从**主插件的全局注入**改成**由 agent-preset 声明**。
 *
 *   - 主插件 `@tencent-connect/dsh-qqbot` 只提供能力服务 `qqbot`（不注册任何工具）；
 *   - 本入口 `inject: ['qqbot']`，在**自己所在的 preset scope** 内注册工具；
 *   - 因为 `tools.register()` 走 `ScopedLayers.effect(callerCtx, …)`，注册落在
 *     preset 层，只有声明了该 preset 的会话才看得到这些工具 —— 对宿主其他会话零侵入。
 *
 * 用法（在某个 agent preset 的 plugins 列表里加一行）：
 *
 * ```yaml
 * plugins:
 *   - id: qqbot-tools
 *     name: '@tencent-connect/dsh-qqbot/tools'
 * ```
 */
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import type { QQBotService } from '../service/qqbot-service.ts';
import { createSendMessageTool } from './send-message-tool.ts';
import { createSendFileTool } from './send-file-tool.ts';
import { createDescribeImageTool } from './describe-image-tool.ts';
import { createMembersTool } from './members-tool.ts';

// ── Cordis 插件元数据 ──
export const name = 'im-qqbot-tools';
export const inject = ['qqbot'];

/** 工具子入口的配置（可在 preset 行里按需关闭某个工具） */
export interface QQBotToolsConfig {
  /** 是否注册 qqbot_send_message（要求 1 的「专门功能发送消息」） */
  sendMessage: boolean;
  /** 是否注册 qqbot_send_file */
  sendFile: boolean;
  /** 是否注册 qqbot_describe_image（还需主插件 vision.enabled） */
  describeImage: boolean;
  /** 是否注册 qqbot_members（可 @ 成员清单） */
  members: boolean;
}

export const Config: Schema<QQBotToolsConfig> = Schema.object({
  sendMessage: Schema.boolean().default(true).description('注册 qqbot_send_message 工具'),
  sendFile: Schema.boolean().default(true).description('注册 qqbot_send_file 工具'),
  describeImage: Schema.boolean().default(true).description('注册 qqbot_describe_image 工具（需 vision.enabled）'),
  members: Schema.boolean().default(true).description('注册 qqbot_members 工具（列出可 @ 的成员）'),
}).default({
  sendMessage: true,
  sendFile: true,
  describeImage: true,
  members: true,
}).description('QQ 通道工具集开关');

/** tools 服务最小接口 */
interface ToolsRegistryLike {
  register(definition: unknown): unknown;
}

/** 插件主体：把 QQ 能力注册成模型可见的工具 */
export async function apply(ctx: Context, config: QQBotToolsConfig): Promise<void> {
  const logger = (ctx as unknown as Record<string, unknown>).logger as
    | { info(msg: string): void; warn(msg: string): void }
    | undefined;

  // inject: ['qqbot'] 保证该服务存在；这里再兜一层，避免服务被移除时抛错
  const service = ctx.get('qqbot') as QQBotService | undefined;
  if (!service) {
    logger?.warn('im-qqbot-tools: qqbot 服务不可用，QQ 工具未注册');
    return;
  }

  const tools = ctx.get('tools') as ToolsRegistryLike | undefined;
  if (!tools?.register) {
    logger?.warn('im-qqbot-tools: tools 服务不可用，QQ 工具未注册');
    return;
  }

  const registered: string[] = [];

  if (config.sendMessage) {
    tools.register(createSendMessageTool(service));
    registered.push('qqbot_send_message');
  }

  if (config.sendFile) {
    tools.register(createSendFileTool(service));
    registered.push('qqbot_send_file');
  }

  if (config.describeImage) {
    const definition = createDescribeImageTool(service);
    if (definition !== undefined) {
      tools.register(definition);
      registered.push('qqbot_describe_image');
    } else {
      logger?.warn('im-qqbot-tools: vision 未启用，qqbot_describe_image 未注册');
    }
  }

  if (config.members) {
    tools.register(createMembersTool(service));
    registered.push('qqbot_members');
  }

  logger?.info(`im-qqbot-tools: 已在本 scope 注册工具 [${registered.join(', ')}]`);
}
