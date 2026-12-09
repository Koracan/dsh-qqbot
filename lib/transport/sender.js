/**
 * 发送者标签 — 注入给模型的署名
 *
 * QQ 的 openid 是 32 位十六进制串，整段塞进 prompt 又长又没信息量
 * （模型只需要能区分不同人）。这里统一截断到前 8 位。
 */
/** 截断长度（openid 前 8 位，足够区分群成员） */
const SHORT_ID_LEN = 8;
/** 截断 openid：超长时保留前 8 位并加省略号 */
export function shortSenderId(senderId) {
    if (senderId.length <= SHORT_ID_LEN)
        return senderId;
    return `${senderId.slice(0, SHORT_ID_LEN)}…`;
}
/**
 * 发送者标签：`名字 (短id)`。
 *
 * 没有名字时只给短 id（不重复写两遍）。
 */
export function senderLabel(name, senderId) {
    const short = shortSenderId(senderId);
    if (name === undefined || name.trim().length === 0)
        return short;
    return `${name} (${short})`;
}
//# sourceMappingURL=sender.js.map