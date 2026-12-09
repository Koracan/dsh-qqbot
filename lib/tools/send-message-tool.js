import { MentionError } from "../features/mention-targets.js";
import { resolveSendTarget } from "../service/qqbot-service.js";
/** 工具名（qqbot 前缀避免与其他通道的同名工具冲突） */
export const SEND_MESSAGE_TOOL_NAME = 'qqbot_send_message';
const DESCRIPTION = 'Deliver text messages to the QQ chat of the current conversation (the user or group you are '
    + 'talking to). Your final answer is not delivered to the chat on its own, so call this tool '
    + 'whenever the user should see a reply. Put every message of one reply in the `text` array so a '
    + 'single call sends them all. '
    + 'In a group you can @ people by writing a placeholder inside the message text: <at:sender> '
    + 'mentions whoever just messaged you, <at:NAME> mentions a group member by nickname (or by the '
    + '8-character short id shown after their name in the chat history), and <at:all> mentions '
    + 'everyone (only when enabled; the bot must be a group admin and it works at most once per '
    + 'group per day). Only people who have spoken in the group or were mentioned there can be '
    + 'resolved - call qqbot_members if you are unsure who is available. An unresolvable name makes '
    + 'the whole call fail with the list of available names: fix it and retry. Never write raw '
    + 'markup such as <@id> or <qqbot-at-user .../>. '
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
                    mentions: { type: 'array', items: { type: 'string' } },
                },
                required: ['target', 'count', 'length'],
                additionalProperties: false,
            },
            render: (_args, value) => {
                const v = value;
                const mentionText = v.mentions !== undefined && v.mentions.length > 0 ? `｜@ ${v.mentions.join('、')}` : '';
                return [{ type: 'text', text: `已发送 ${v.count} 条消息（共 ${v.length} 字） → ${v.target}${mentionText}` }];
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
            // 目标 + 「是不是当前会话」：<at:sender> 只在发往当前会话时成立
            const { target: replyTarget, sameSession } = resolveSendTarget(service, exec.agent, target);
            const senderId = sameSession ? service.resolveSenderId(exec.agent) : undefined;
            const mentionOptions = { ...(senderId !== undefined ? { senderId } : {}), sameSession };
            // 先把这一批消息里的 @ 全解析一遍：有一条写错就整批不发（不留半截状态）
            try {
                service.validateMentions(replyTarget, messages, mentionOptions);
            }
            catch (error) {
                if (error instanceof MentionError)
                    throw new Error(`qqbot_send_message: ${error.message}`);
                throw error;
            }
            let length = 0;
            const mentions = new Set();
            for (const [index, message] of messages.entries()) {
                try {
                    const sent = await service.sendMessage(replyTarget, message, mentionOptions);
                    for (const label of sent.mentions)
                        mentions.add(label);
                }
                catch (error) {
                    // @ 解析失败发生在发送之前：一条都没发出去，把面向模型的纠错提示原样带上
                    if (error instanceof MentionError)
                        throw new Error(`qqbot_send_message: ${error.message}`);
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
                mentions: [...mentions],
            };
        },
    };
}
//# sourceMappingURL=send-message-tool.js.map