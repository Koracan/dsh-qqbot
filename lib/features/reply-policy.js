import { resolveReplyMode } from "../config.js";
import { ConversationBuffer } from "./conversation-buffer.js";
import { createValueScorer } from "./value-scorer.js";
/**
 * 机器人发言记录 —— 追问判定（回合状态）与「引用的是机器人」识别都依赖它。
 * 每个会话只保留最近若干条，避免无界增长。
 */
export class DialogTracker {
    replies = new Map();
    limit;
    constructor(limit = 20) {
        this.limit = limit > 0 ? limit : 20;
    }
    /** 记录一条已成功送达的机器人发言（空白内容忽略） */
    noteBotReply(key, content) {
        const text = content.trim();
        if (text.length === 0)
            return;
        let list = this.replies.get(key);
        if (list === undefined) {
            list = [];
            this.replies.set(key, list);
        }
        list.push(text);
        while (list.length > this.limit)
            list.shift();
    }
    /** 最近一条机器人发言 */
    lastBotReply(key) {
        const list = this.replies.get(key);
        return list === undefined || list.length === 0 ? undefined : list[list.length - 1];
    }
    /** 最近的机器人发言（旧 → 新） */
    recentBotReplies(key) {
        return [...(this.replies.get(key) ?? [])];
    }
    /** 清空某会话的记录 */
    clear(key) {
        this.replies.delete(key);
    }
}
/**
 * 依据配置创建回复策略。
 *
 * scored 模式下若打分器创建失败（模型/依赖缺失），scorer 为 undefined，
 * 此时策略退化为「全部回复」——宁可多花 token 也别漏接消息。
 */
export function createReplyPolicy(config, logger) {
    const mode = resolveReplyMode(config);
    const buffer = new ConversationBuffer();
    const dialog = new DialogTracker();
    if (mode !== 'scored') {
        return { mode, buffer, dialog };
    }
    if (!config.scorer.enabled) {
        logger.warn('im-qqbot: replyMode=scored 但 scorer.enabled=false —— 退化为「所有消息都回复」');
        return { mode, buffer, dialog };
    }
    const scorer = createValueScorer({
        threshold: config.scorer.threshold,
        minConfidence: config.scorer.minConfidence,
        botNames: config.scorer.botNames,
        ...(config.scorer.modelDir ? { modelDir: config.scorer.modelDir } : {}),
        ...(config.scorer.samplesFile ? { samplesFile: config.scorer.samplesFile } : {}),
        maxEmbedChars: config.scorer.maxEmbedChars,
        enabled: true,
        logger,
    });
    // 后台预热：加载模型 + 预计算样例向量，不阻塞首条消息
    scorer.warmup();
    return { mode, buffer, scorer, dialog };
}
//# sourceMappingURL=reply-policy.js.map