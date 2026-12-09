import { resolveReplyMode } from "../config.js";
import { errorHandler, messageFilter, accessPolicy, mentionGate, contentSanitizer, rateLimiter, slashCommand, typingIndicator, quoteRef, historyBuffer, envelopeFormatter, } from '@tencent-connect/qqbot-nodejs';
import { buildCommandList } from "../commands/index.js";
import { attachmentProcessor } from "../middleware/attachment.js";
import { faceTagResolver } from "../middleware/face-tags.js";
import { inboundMentionText } from "../middleware/inbound-mentions.js";
import { questionAnswer } from "../middleware/question-answer.js";
import { createMessageHandlingMiddleware } from "../middleware/message-handling.js";
import { mentionDirectory } from "../middleware/mention-directory.js";
import { getHistoryStore, historyGroupKey } from "../features/history-store.js";
import { getMemberDirectory } from "../features/member-directory.js";
import { messageSenderName } from "../shared/message-sender-name.js";
export function setupMiddlewares(bot, config, manager, logger) {
    // 1. 错误兜底（最外层洋葱皮）
    bot.use(errorHandler());
    // 2. 消息过滤：bot 回声 + 消息去重
    bot.use(messageFilter({ skipSelfEcho: false }));
    // 群消息的 @ 门控。
    //
    // mention 模式：非 @ 的群消息直接 ctx.stop() 掉，不进入入站处理。
    // all / scored 模式：必须 **passthrough** —— 走完中间件链但标记
    // `state.mention.shouldAnswer = false`，交给 handleInbound 自己裁决。
    // 否则 SDK 会在链首就把闲聊掐掉：打分器永远看不到这些消息，
    // 累积缓冲永远是空的，历史注入也就无从谈起（scored 模式等于退化成
    // 「只回 @ 且在缓冲里什么都攒不到」）。SDK 文档里明确为这种用法留了
    // passthrough。
    const mention = mentionGate({
        requireMentionInGroup: config.requireMention,
        passthrough: resolveReplyMode(config) !== 'mention',
    });
    const limit = rateLimiter();
    // 有效网页邀请是加白入口，必须先于访问控制；普通消息仍走下方策略。
    bot.use(async (ctx, next) => {
        const service = manager.accountAccess;
        const content = ctx.message.content
            .replaceAll(`<@!${config.appId}>`, '').replaceAll(`<@${config.appId}>`, '').trim();
        if (!service || !content || content.length > 32 || !service.isActivePairCode(content)) {
            await next();
            return;
        }
        await mention(ctx, async () => limit(ctx, async () => {
            try {
                const result = service.beginClaimFromMessage(ctx.replyTarget.scope, ctx.replyTarget.targetId, content, ctx.message.senderId, messageSenderName(ctx.message));
                await ctx.bot.sendText(ctx.replyTarget, result.message);
            }
            catch (err) {
                logger.error(`im-qqbot: 认领处理失败: ${err instanceof Error ? err.message : String(err)}`);
                try {
                    await ctx.bot.sendText(ctx.replyTarget, '⚠️ 认领处理失败，请稍后重试。');
                }
                catch { /* reply best-effort */ }
            }
            ctx.stop('claim-result');
        }));
    });
    // 3. 访问控制（空名单 = 拒绝所有人，fail-closed）
    bot.use((ctx, next) => {
        const access = manager.accountAccess?.currentAccess() ?? config.access;
        return accessPolicy({
            c2c: { mode: access.c2cMode, allow: access.c2cAllow },
            group: { mode: access.groupMode, allow: access.groupAllow },
            onBlock: (_ctx, reason) => { if (config.debug)
                logger.debug('Access blocked: ' + reason); },
        })(ctx, next);
    });
    // 4. 表情标签 → 可读文本。
    //    必须早于 historyBuffer：历史在消息到达时就把正文记进缓冲，晚一步表情
    //    标签就会以原始 <faceType=...> 形态留在历史里（且清洗器会把它写成
    //    「未知表情」占位符）。
    bot.use(faceTagResolver({ logger, debug: config.debug }));
    // 4.5 入站 @ 标记 → @昵称。必须早于 historyBuffer（第 5 道）：历史在消息到达时就
    //     记下正文，晚了模型翻历史看到的还是一串裸 member_openid。机器人自己的标记
    //     原样保留，留给 @ 门控与 contentSanitizer（见 middleware/inbound-mentions.ts）。
    bot.use(inboundMentionText({ selfId: config.appId }));
    // 5. 群历史缓冲 — 放在门控之前，确保所有消息（含未 @bot）都计入上下文
    //    store 走共享单例（getHistoryStore），groupKey 带 appId 前缀，供回复后清空
    bot.use(historyBuffer({
        limit: config.historyLimit,
        store: getHistoryStore(),
        recordOnSkip: true,
        groupKey: (ctx) => {
            const gid = ctx.message.groupOpenid;
            if (ctx.message.kind !== 'group' || !gid)
                return undefined;
            return historyGroupKey(config.appId, gid);
        },
    }));
    // 5.5 成员目录登记 — 必须早于 @ 门控。mention 模式下没 @bot 的群消息会在第 6 道
    //     ctx.stop() 掉，晚一步目录就只认识「@ 过机器人的人」，模型也就没法 @ 其他群友。
    //     放在访问控制之后：被拦掉的人不该成为可 @ 对象。
    bot.use(mentionDirectory({ directory: getMemberDirectory(), logger, debug: config.debug }));
    // 6. 群聊 @bot 门控
    bot.use(mention);
    // 7. 内容清洗（去 @marker、多余空白）。
    //    parseFaceTags 关闭：表情已在第 4 道解析完，剩下认不出的标签直接剥掉，
    //    不能让 SDK 写成「【表情: 未知表情】」这种会被模型当真话的占位符。
    bot.use(contentSanitizer({
        parseFaceTags: false,
    }));
    // 7. 三层限流（sender / group / global）
    bot.use(limit);
    // 8. 斜杠命令（在 concurrencyGuard 之前，命令匹配后不排队直接响应）
    const slash = slashCommand({
        // 关闭 autoHelp：help 命令由 qqbot 注册为 /bot-help，
        // 避免 SDK 再自动注册一个无前缀的 /help 造成重复
        autoHelp: false,
        commands: buildCommandList({ manager, config, logger }),
    });
    bot.use(slash.middleware);
    bot.use(async (ctx, next) => {
        if (ctx.message.content.trim().startsWith('/')) {
            const service = manager.accountAccess;
            const error = service ? service.commandAccessError(ctx.message.senderId) : '斜杠命令服务尚未就绪。';
            await ctx.bot.sendText(ctx.replyTarget, error ?? '未知命令，请发送 /bot-help 查看可用命令。');
            ctx.stop(error ? 'slash-command-access-denied' : 'unknown-command');
            return;
        }
        await next();
    });
    // 8.5. 待答问题截获（在 concurrencyGuard 之前，答案消息不排队直接作答）
    bot.use(questionAnswer(manager));
    // 9. 消息处理方式：排队（同 peer 串行 + 忙时缓冲合并）／插话（不串行直通）
    //    斜杠命令与待答问题在上方，不受影响。插话模式不挂守卫，消息直接抵达
    //    handleInbound 后由 agent.steer() 补充到当前任务。
    const handling = createMessageHandlingMiddleware(config);
    if (handling)
        bot.use(handling);
    // 10. C2C 输入状态指示
    bot.use(typingIndicator());
    // 11. 引用消息解析（记录 + 解析被引用原文）
    bot.use(quoteRef({
        maxSize: 500,
        preferMsgElements: true,
    }));
    // 11.5. 附件下载（file 附件下载到本地，供 @提及 / 工具访问）
    bot.use(attachmentProcessor(config, logger));
    // 12. 上下文组装（将 history + quote + sender 组成 envelope）
    bot.use(envelopeFormatter({
        historyLimit: config.historyLimit,
        includeQuote: true,
        includeSender: true,
    }));
}
//# sourceMappingURL=middleware-setup.js.map