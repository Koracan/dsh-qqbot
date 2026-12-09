import { senderLabel } from "./sender.js";
/** state 上挂合并清单的键 */
export const MERGED_MESSAGES_KEY = 'qqbotMergedMessages';
/** 从中间件上下文里抓一条消息的「作者视角」信息 */
function capture(ctx) {
    const message = ctx.message;
    const state = ctx.state;
    const quote = state.quote;
    return {
        senderId: message.senderId,
        ...(message.senderName !== undefined ? { senderName: message.senderName } : {}),
        content: message.content ?? '',
        ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
        wasMentioned: state.mention?.wasMentioned ?? false,
        ...(quote !== undefined ? { quote } : {}),
    };
}
/** 渲染一条消息的署名行：`[名字 (短id)] 正文` */
export function renderAttributedLine(message) {
    const body = message.content.replace(/\s*\n\s*/g, ' ⏎ ').trim();
    return body.length > 0
        ? `[${senderLabel(message.senderName, message.senderId)}] ${body}`
        : `[${senderLabel(message.senderName, message.senderId)}]`;
}
/**
 * 自定义合并：保留每条消息各自的发送者。
 *
 * 作为 `concurrencyGuard` 的 `onMerge` 使用：
 *   - survivor 仍是第一条（SDK 的机制要求），但它的 content 被换成带署名的多行文本；
 *   - 每条消息的结构化信息挂在 `state[MERGED_MESSAGES_KEY]` 上，供入站处理还原；
 *   - 附件保持「全部并入」（附件下载中间件在合并之后运行，需要看到全部附件）。
 */
export function mergePreservingAuthors(buffered) {
    const survivor = buffered[0];
    if (survivor === undefined)
        throw new Error('mergePreservingAuthors: empty batch');
    if (buffered.length === 1)
        return survivor;
    const messages = buffered.map((ctx) => capture(ctx));
    // 正文渲染成带署名的多行文本（模型侧也能看清谁说了什么）
    const rendered = messages.map((m) => renderAttributedLine(m)).join('\n');
    survivor.message.content = rendered;
    // 附件全部并入（附件下载中间件在合并之后运行）
    const attachments = messages.flatMap((m) => m.attachments ?? []);
    if (attachments.length > 0)
        survivor.message.attachments = attachments;
    // 结构化清单挂到 state，供入站处理逐条还原
    const state = survivor.state;
    state[MERGED_MESSAGES_KEY] = messages;
    return survivor;
}
/** 读取合并清单（没有合并过则返回 undefined） */
export function readMergedMessages(state) {
    if (state === null || typeof state !== 'object')
        return undefined;
    const messages = state[MERGED_MESSAGES_KEY];
    if (!Array.isArray(messages) || messages.length === 0)
        return undefined;
    return messages;
}
/** 会话键（与自建缓冲一致） */
export function mergedConversationKey(scope, peerId) {
    return `${scope}:${peerId}`;
}
//# sourceMappingURL=merged-messages.js.map