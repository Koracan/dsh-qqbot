import Schema from '@deepseek-ai/schemastery';
import { createSendMessageTool } from "./send-message-tool.js";
import { createSendFileTool } from "./send-file-tool.js";
import { createDescribeImageTool } from "./describe-image-tool.js";
import { createMembersTool } from "./members-tool.js";
// ── Cordis 插件元数据 ──
export const name = 'im-qqbot-tools';
export const inject = ['qqbot'];
export const Config = Schema.object({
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
/** 插件主体：把 QQ 能力注册成模型可见的工具 */
export async function apply(ctx, config) {
    const logger = ctx.logger;
    // inject: ['qqbot'] 保证该服务存在；这里再兜一层，避免服务被移除时抛错
    const service = ctx.get('qqbot');
    if (!service) {
        logger?.warn('im-qqbot-tools: qqbot 服务不可用，QQ 工具未注册');
        return;
    }
    const tools = ctx.get('tools');
    if (!tools?.register) {
        logger?.warn('im-qqbot-tools: tools 服务不可用，QQ 工具未注册');
        return;
    }
    const registered = [];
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
        }
        else {
            logger?.warn('im-qqbot-tools: vision 未启用，qqbot_describe_image 未注册');
        }
    }
    if (config.members) {
        tools.register(createMembersTool(service));
        registered.push('qqbot_members');
    }
    logger?.info(`im-qqbot-tools: 已在本 scope 注册工具 [${registered.join(', ')}]`);
}
//# sourceMappingURL=index.js.map