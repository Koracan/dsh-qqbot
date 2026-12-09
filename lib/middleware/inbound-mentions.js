import { normalizeInboundMentions, parseInboundMentions, selfMentionIds } from "../transport/mentions.js";
/** 正文里可能含 @ 标记的快速判断（`<@id>` / `<@all>` / 回显的 `<qqbot-at-...>`） */
const HAS_MENTION_MARKUP = /<@|qqbot-at-/i;
/** 构建入站 @ 改写中间件 */
export function inboundMentionText(options = {}) {
    const extraSelf = options.selfId?.trim();
    return async (ctx, next) => {
        const content = ctx.message.content;
        if (typeof content === 'string' && HAS_MENTION_MARKUP.test(content)) {
            const mentions = normalizeInboundMentions(ctx.message.mentions);
            const keepIds = [
                ...selfMentionIds(ctx.message.mentions),
                ...(extraSelf !== undefined && extraSelf.length > 0 ? [extraSelf] : []),
            ];
            const { text } = parseInboundMentions(content, mentions, { keepIds });
            if (text !== content)
                ctx.message.content = text;
        }
        await next();
    };
}
//# sourceMappingURL=inbound-mentions.js.map