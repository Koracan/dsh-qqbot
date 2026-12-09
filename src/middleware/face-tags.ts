/**
 * 表情标签中间件 — 在 SDK 的内容清洗之前把 QQ 表情落成可读文本
 *
 * 必须早于两道中间件：
 *  - historyBuffer（第 5 道）在消息**到达时**就把正文记进历史缓冲，晚了表情标签
 *    会以原始 `<faceType=...>` 形态留在历史里；
 *  - contentSanitizer（第 7 道）开着 parseFaceTags 时会把解不出名字的表情写成
 *    「【表情: 未知表情】」占位符，模型会把它当成用户真的说了这三个字。
 *    这里统一解析后，清洗器只负责去 @marker（parseFaceTags 已关闭）。
 */
import type { Middleware } from '@tencent-connect/qqbot-nodejs';
import { resolveFaceTags } from '../features/face-tags.ts';
import type { Logger } from '../types.ts';

/**
 * @param debug 是否把「表情标签没有名字、已丢弃」写进 debug 日志。
 *   线上排查「表情为什么没进来」需要它，但正文片段属于用户内容，默认不记。
 */
export function faceTagResolver(options: { logger: Logger; debug?: boolean }): Middleware {
  const { logger, debug = false } = options;
  return async (ctx, next) => {
    const content = ctx.message.content;
    if (typeof content === 'string' && content.includes('<face')) {
      ctx.message.content = resolveFaceTags(
        content,
        debug ? (tag) => { logger.debug(`im-qqbot: 表情标签没有可用的名字，已丢弃: ${tag.slice(0, 160)}`); } : undefined,
      );
    }
    await next();
  };
}

