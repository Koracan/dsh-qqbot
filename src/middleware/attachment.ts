/**
 * 富媒体下载中间件 — 在中间件链中下载 image/video/file 附件
 *
 * 结果写入 ctx.state.downloadedFiles，供 handleInbound 读取。
 * 下载失败不阻断消息（记录告警后放行），确保附件异常不影响正常文本处理。
 */
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { downloadMediaAttachments, type DownloadedFile } from '../transport/attachment.ts';
import { getHistoryStore, historyGroupKey } from '../features/history-store.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { Logger, QuotedAttachment, RawAttachment } from '../types.ts';

/**
 * 把本条群消息的图片记进历史缓冲的图片索引。
 *
 * historyBuffer 在消息到达时就把正文记好了（那会儿还没下载），所以图片要单独
 * 补一份，按 messageId 关联；后续被 @ 唤醒时，历史里那句「[图片]」才能真正
 * 带上图片块（见 transport/inbound.ts 的 sdkHistoryLines）。
 */
function recordHistoryMedia(
  ctx: MiddlewareContext,
  config: ImQQBotConfig,
  downloaded: readonly DownloadedFile[],
): void {
  const message = ctx.message as { kind?: string; groupOpenid?: string; messageId?: string };
  if (message.kind !== 'group' || message.groupOpenid === undefined || message.messageId === undefined) return;
  const images = downloaded.filter((file) => file.contentType === 'image').map((file) => file.localPath);
  if (images.length === 0) return;
  getHistoryStore().attachMedia(historyGroupKey(config.appId, message.groupOpenid), message.messageId, images);
}

export function attachmentProcessor(config: ImQQBotConfig, logger: Logger) {
  return async (ctx: MiddlewareContext, next: () => Promise<void>): Promise<void> => {
    const msg = ctx.message as { attachments?: RawAttachment[] };

    try {
      // 当前消息附件
      const downloaded = await downloadMediaAttachments(msg.attachments, config.media, logger);
      ctx.state.downloadedFiles = downloaded;
      recordHistoryMedia(ctx, config, downloaded);

      // 引用消息附件：转成 RawAttachment 结构复用下载（voice 由 downloadMediaAttachments 自动跳过）
      const quoteAttachments = (ctx.state as { quote?: { attachments?: QuotedAttachment[] } }).quote?.attachments;
      if (quoteAttachments && quoteAttachments.length > 0) {
        const rawQuote = quoteAttachments
          .filter(a => a.url)
          .map((a): RawAttachment => ({
            content_type: a.contentType ?? '',
            filename: a.filename ?? '',
            size: 0,
            url: a.url as string,
          }));
        const downloadedQuote = await downloadMediaAttachments(rawQuote, config.media, logger);
        ctx.state.downloadedQuoteFiles = downloadedQuote;
      }
    } catch (err) {
      logger.warn(`im-qqbot: attachment download failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    await next();
  };
}
