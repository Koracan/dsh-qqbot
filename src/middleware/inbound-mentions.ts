/**
 * 入站 @ 标记 → 可读文本（`@昵称`）
 *
 * QQ 全量模式下正文里的 @ 是 `<@member_openid>`、@全体 是 `<@all>`；原样进上下文会让
 * 模型看到一串 32 位 id，也没法照着回话。这里换成 `@昵称`（与成员目录同一套名字），
 * 模型写 `<at:张三>` 时才对得上。
 *
 * 位置：表情解析之后、historyBuffer 之前 —— 历史在消息**到达时**就把正文记进缓冲，
 * 晚一步改写只对当轮生效，模型翻历史看到的还是裸 id。
 *
 * 机器人自己的 @ 标记原样保留（keepIds）：@ 门控在它之后，可能靠正文标记兜底判定
 * 「是否 @ 了我」，提前抹掉会让机器人漏答；真正的清理交给下游 contentSanitizer。
 */
import type { Middleware } from '@tencent-connect/qqbot-nodejs';
import { normalizeInboundMentions, parseInboundMentions, selfMentionIds } from '../transport/mentions.ts';

export interface InboundMentionOptions {
  /** 配置里的 appId：部分部署的 @bot 标记用 appId 而不是 member_openid */
  selfId?: string;
}

/** 正文里可能含 @ 标记的快速判断（`<@id>` / `<@all>` / 回显的 `<qqbot-at-...>`） */
const HAS_MENTION_MARKUP = /<@|qqbot-at-/i;

/** 构建入站 @ 改写中间件 */
export function inboundMentionText(options: InboundMentionOptions = {}): Middleware {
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
      if (text !== content) ctx.message.content = text;
    }
    await next();
  };
}

