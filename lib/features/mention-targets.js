import { MENTION_ALL_LABEL, isMentionableId, } from "../transport/mentions.js";
import { memberLabel } from "./member-directory.js";
/**
 * 面向模型的 @ 解析失败。
 *
 * 单独一个类型：工具据此把报错原样抛给模型（带候选名单/开关提示），而不是包装成
 * 「第 N 条消息发送失败」那种通用错误。
 */
export class MentionError extends Error {
    constructor(message) {
        super(message);
        this.name = 'MentionError';
    }
}
/** 「@ 本轮发送者」的写法 */
const SENDER_REFS = new Set(['sender', 'me', 'trigger', '发送者', '我']);
/** 「@ 全体成员」的写法（含模型可能照抄的可读标签） */
const ALL_REFS = new Set(['all', 'everyone', 'everybody', '全体', '全体成员', '所有人']);
/** 引用归一：去空白、去开头 @、去截断省略号、小写（服务端按它做解析缓存键） */
export function foldMentionRef(ref) {
    return String(ref ?? '')
        .trim()
        .replace(/^@+/, '')
        .replace(/(?:…|\.{3,})$/, '')
        .trim()
        .toLowerCase();
}
/** 成员 → 平台目标；openid 不可直接用时报错（目录数据异常不能变成裸标签） */
function mentionOf(member) {
    if (!isMentionableId(member.openid)) {
        throw new MentionError(`成员「${memberLabel(member)}」的 openid 不可用于 @，换个人试试`);
    }
    return {
        mention: { kind: 'user', openid: member.openid, label: memberLabel(member) },
        label: memberLabel(member),
    };
}
/** 把解析失败翻译成模型能照着改的话 */
function explainFailure(ref, failure) {
    if (failure.reason === 'ambiguous') {
        return `有多个人叫「${ref}」：${failure.candidates.join('、')}。`
            + '用 <at:短id> 指定其中一个（括号里的 8 位就是短 id）';
    }
    if (failure.reason === 'empty') {
        return '<at:...> 里没有名字：写 <at:sender>、<at:昵称>、<at:短id> 或 <at:all>';
    }
    if (failure.candidates.length > 0) {
        return `这个会话里没有「${ref}」的记录。可以 @ 的人：${failure.candidates.join('、')}；`
            + '只有说过话或被 @ 过的人才认得出来，名字对不上就换 <at:短id>';
    }
    return '这个会话里还没记下任何人（只有说过话或被 @ 过的人才能 @；不确定就先调 qqbot_members）';
}
/**
 * 解析一个 `<at:...>` 引用。
 *
 * 顺序：@全体 → 发送者 → 成员目录（昵称 / 完整 openid / 短 id 前缀）。
 * 失败抛 MentionError，文案里带候选名单或开关提示。
 */
export function resolveMentionTarget(ref, options) {
    const folded = foldMentionRef(ref);
    if (folded.length === 0)
        throw new MentionError(explainFailure(ref, { reason: 'empty', candidates: [] }));
    if (ALL_REFS.has(folded)) {
        if (options.scope !== 'group') {
            throw new MentionError('私聊里没有「全体成员」，把这个 @ 去掉');
        }
        if (!options.allowEveryone) {
            throw new MentionError('@全体成员 没有开启（mention.allowEveryone=false）；去掉这个 @，或让管理员在配置里打开');
        }
        return { mention: { kind: 'all' }, label: MENTION_ALL_LABEL };
    }
    if (SENDER_REFS.has(folded)) {
        const senderId = options.senderId;
        if (senderId === undefined) {
            throw new MentionError('<at:sender> 只对当前会话有效：显式 target 发到别的会话时没有「发送者」可 @');
        }
        if (!isMentionableId(senderId)) {
            throw new MentionError('当前发送者的 openid 不可用于 @，换 <at:昵称> 试试');
        }
        const member = options.directory.get(options.scope, options.targetId, senderId);
        const label = member === undefined ? '发送者' : memberLabel(member);
        return { mention: { kind: 'user', openid: senderId, label }, label };
    }
    if (!options.allowOthers) {
        throw new MentionError(`只允许 @ 本轮发送者（mention.allowOthers=false）；要 @ 「${ref}」得先打开这个开关，或改用 <at:sender>`);
    }
    const found = options.directory.resolve(options.scope, options.targetId, ref);
    if (!found.ok)
        throw new MentionError(explainFailure(ref, found));
    return mentionOf(found.member);
}
//# sourceMappingURL=mention-targets.js.map