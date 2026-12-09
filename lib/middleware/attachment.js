import { downloadMediaAttachments } from "../transport/attachment.js";
import { getHistoryStore, historyGroupKey } from "../features/history-store.js";
/**
 * 把本条群消息的图片记进历史缓冲的图片索引。
 *
 * historyBuffer 在消息到达时就把正文记好了（那会儿还没下载），所以图片要单独
 * 补一份，按 messageId 关联；后续被 @ 唤醒时，历史里那句「[图片]」才能真正
 * 带上图片块（见 transport/inbound.ts 的 sdkHistoryLines）。
 */
function recordHistoryMedia(ctx, config, downloaded) {
    const message = ctx.message;
    if (message.kind !== 'group' || message.groupOpenid === undefined || message.messageId === undefined)
        return;
    const images = downloaded.filter((file) => file.contentType === 'image').map((file) => file.localPath);
    if (images.length === 0)
        return;
    getHistoryStore().attachMedia(historyGroupKey(config.appId, message.groupOpenid), message.messageId, images);
}
export function attachmentProcessor(config, logger) {
    return async (ctx, next) => {
        const msg = ctx.message;
        try {
            // 当前消息附件
            const downloaded = await downloadMediaAttachments(msg.attachments, config.media, logger);
            ctx.state.downloadedFiles = downloaded;
            recordHistoryMedia(ctx, config, downloaded);
            // 引用消息附件：转成 RawAttachment 结构复用下载（voice 由 downloadMediaAttachments 自动跳过）
            const quoteAttachments = ctx.state.quote?.attachments;
            if (quoteAttachments && quoteAttachments.length > 0) {
                const rawQuote = quoteAttachments
                    .filter(a => a.url)
                    .map((a) => ({
                    content_type: a.contentType ?? '',
                    filename: a.filename ?? '',
                    size: 0,
                    url: a.url,
                }));
                const downloadedQuote = await downloadMediaAttachments(rawQuote, config.media, logger);
                ctx.state.downloadedQuoteFiles = downloadedQuote;
            }
        }
        catch (err) {
            logger.warn(`im-qqbot: attachment download failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        await next();
    };
}
//# sourceMappingURL=attachment.js.map