import { resolveToolTarget } from "../service/qqbot-service.js";
/** 工具名（qqbot 前缀避免与其他通道的同名工具冲突） */
export const SEND_MESSAGE_TOOL_NAME = 'qqbot_send_message';
const DESCRIPTION = 'Deliver text messages to the QQ chat of the current conversation (the user or group you are '
    + 'talking to). Your final answer is not delivered to the chat on its own, so call this tool '
    + 'whenever the user should see a reply. Put every message of one reply in the `text` array so a '
    + 'single call sends them all. '
    + 'Set `target` only when the messages belong to a different chat than the current one.';
/** 构造 qqbot_send_message 的工具定义 */
export function createSendMessageTool(service) {
    return {
        name: SEND_MESSAGE_TOOL_NAME,
        description: DESCRIPTION,
        parameters: {
            type: 'object',
            properties: {
                text: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Messages to deliver, in order. One entry per QQ message. Markdown is supported.',
                },
                target: {
                    type: 'string',
                    description: 'Optional send target as "c2c:openid" or "group:openid". Omit to send to the current conversation.',
                },
            },
            required: ['text'],
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: {
                    target: { type: 'string' },
                    count: { type: 'integer' },
                    length: { type: 'integer' },
                },
                required: ['target', 'count', 'length'],
                additionalProperties: false,
            },
            render: (_args, value) => {
                const v = value;
                return [{ type: 'text', text: `已发送 ${v.count} 条消息（共 ${v.length} 字） → ${v.target}` }];
            },
        },
        async execute(args, exec) {
            const { text, target } = args;
            // 只接受数组。模型常把多条消息折叠成一条字符串（甚至 JSON.stringify 成
            // '["a","b"]'），那样整段回复会被揉成一坨或连方括号一起发出去，
            // 所以这里显式拒绝并给出可纠正的报错。
            if (typeof text === 'string') {
                const trimmed = text.trim();
                if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
                    throw new Error('qqbot_send_message: `text` was given a JSON-encoded string — pass the array itself, '
                        + 'not JSON.stringify(...) of it; a JSON-encoded string is rejected');
                }
                throw new Error('qqbot_send_message: `text` must be a non-empty array of strings (got a bare string)');
            }
            if (!Array.isArray(text) || text.length === 0) {
                throw new Error('qqbot_send_message: `text` must be a non-empty array of strings');
            }
            const messages = text;
            for (const [index, message] of messages.entries()) {
                if (typeof message !== 'string' || message.trim().length === 0) {
                    throw new Error(`qqbot_send_message: \`text[${index}]\` must be a non-empty string`);
                }
            }
            const replyTarget = resolveToolTarget(service, exec.agent, target);
            let length = 0;
            for (const [index, message] of messages.entries()) {
                try {
                    await service.sendMessage(replyTarget, message);
                }
                catch (error) {
                    const detail = error instanceof Error ? error.message : String(error);
                    const progress = index === 0 ? 'none delivered' : `${index}/${messages.length} delivered`;
                    throw new Error(`qqbot_send_message: message ${index + 1}/${messages.length} failed`
                        + ` (${progress}): ${detail}`);
                }
                length += message.length;
            }
            return {
                target: `${replyTarget.scope}:${replyTarget.targetId}`,
                count: messages.length,
                length,
            };
        },
    };
}
//# sourceMappingURL=send-message-tool.js.map