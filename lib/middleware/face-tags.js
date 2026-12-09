import { resolveFaceTags } from "../features/face-tags.js";
/**
 * @param debug 是否把「表情标签没有名字、已丢弃」写进 debug 日志。
 *   线上排查「表情为什么没进来」需要它，但正文片段属于用户内容，默认不记。
 */
export function faceTagResolver(options) {
    const { logger, debug = false } = options;
    return async (ctx, next) => {
        const content = ctx.message.content;
        if (typeof content === 'string' && content.includes('<face')) {
            ctx.message.content = resolveFaceTags(content, debug ? (tag) => { logger.debug(`im-qqbot: 表情标签没有可用的名字，已丢弃: ${tag.slice(0, 160)}`); } : undefined);
        }
        await next();
    };
}
//# sourceMappingURL=face-tags.js.map