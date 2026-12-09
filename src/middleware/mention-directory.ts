/**
 * 成员目录登记中间件 — 每条入站消息都把「说话人 + 被 @ 的人」记进目录
 *
 * 位置：historyBuffer 之后、mention 门控之前。
 *   - 必须早于门控：mention 模式会把没 @bot 的群消息 ctx.stop() 掉，晚一步目录就只认识
 *     @ 过机器人的人，模型也就没法 @ 其他群友；
 *   - 必须晚于 messageFilter / accessPolicy：被拦掉的消息不该进目录 —— 拒绝访问的人
 *     不应该成为可 @ 对象。
 *
 * 只读：不改正文、不改 state；登记失败只 warn，绝不阻断消息处理（目录是增强能力，
 * 不是消息通路的必经环节）。
 */
import type { Middleware, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import type { MemberDirectory, MentionMemberInput } from '../features/member-directory.ts';
import { normalizeInboundMentions } from '../transport/mentions.ts';
import type { ChatScope, Logger } from '../types.ts';

/** 一条入站消息能登记的一批成员 */
export interface InboundMemberBatch {
  scope: ChatScope;
  /** 会话键的 peer 部分：群聊 group_openid，私聊 user_openid（与 inbound.ts 的 peerId 同义） */
  targetId: string;
  users: MentionMemberInput[];
}

/** 名字长度上限（与目录一致） */
const MAX_NAME_CHARS = 100;

/** 取第一个非空字符串（压空白、截断）；全空返回 undefined */
function firstText(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const text = value.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
    if (text.length === 0) continue;
    return text.length > MAX_NAME_CHARS ? text.slice(0, MAX_NAME_CHARS) : text;
  }
  return undefined;
}

/** 原始事件里的 author（群聊只有它同时带 member_openid / member_nickname / member_role） */
function rawAuthor(message: QQBotInboundMessage): Record<string, unknown> {
  const raw = message.raw as unknown as { author?: unknown } | undefined;
  const author = raw?.author;
  return author !== null && typeof author === 'object' ? author as Record<string, unknown> : {};
}

/**
 * 从入站消息里收集可登记的成员。
 *
 * @returns 没有可登记内容（或不属于 QQ 通道的 kind）时返回 undefined
 */
export function collectInboundMembers(message: QQBotInboundMessage): InboundMemberBatch | undefined {
  // 频道 / 私信不在 QQ 通道的处理范围（guild/dm 没有 member_openid 语义）
  if (message.kind !== 'group' && message.kind !== 'c2c') return undefined;

  const author = rawAuthor(message);
  const users: MentionMemberInput[] = [];

  // 说话人：成员 id 优先取群维度字段，名字优先取群内昵称（群友认得的是后者）
  const senderId = firstText(author.member_openid, author.user_openid, message.author?.id, message.senderId);
  if (senderId !== undefined) {
    const name = firstText(author.member_nickname, author.nickname, author.username, message.senderName, message.author?.name);
    const role = firstText(author.member_role);
    users.push({
      openid: senderId,
      ...(name !== undefined ? { name } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(message.senderIsBot === true || message.author?.isBot === true ? { isBot: true } : {}),
    });
  }

  // 被 @ 的人：平台给了结构化 mentions[]，名字/角色比正文里的裸 id 可靠
  for (const mention of normalizeInboundMentions(message.mentions)) {
    if (mention.openid === undefined) continue;
    users.push({
      openid: mention.openid,
      ...(mention.name !== undefined ? { name: mention.name } : {}),
      ...(mention.role !== undefined ? { role: mention.role } : {}),
      ...(mention.isBot === true ? { isBot: true } : {}),
    });
  }

  if (users.length === 0) return undefined;

  const scope: ChatScope = message.kind === 'group' ? 'group' : 'c2c';
  // 群聊用 group_openid 当会话键；缺失时回落到发送者（与 inbound.ts 的 peerId 推导一致）
  const targetId = firstText(
    scope === 'group' ? message.groupOpenid : undefined,
    message.senderId,
    senderId,
  );
  if (targetId === undefined) return undefined;

  return { scope, targetId, users };
}

/** 登记中间件的配置 */
export interface MentionDirectoryOptions {
  /** 共享目录（能力服务解析时必须用同一份，见 getMemberDirectory） */
  directory: MemberDirectory;
  logger?: Logger;
  /** 是否把「登记了几个人」写进 debug 日志（默认不写：量太大且含昵称） */
  debug?: boolean;
}

/** 构建成员目录登记中间件 */
export function mentionDirectory(options: MentionDirectoryOptions): Middleware {
  const { directory, logger, debug = false } = options;
  return async (ctx, next) => {
    try {
      const batch = collectInboundMembers(ctx.message);
      if (batch !== undefined) {
        directory.record(batch.scope, batch.targetId, batch.users);
        if (debug) {
          logger?.debug(`im-qqbot: 成员目录登记 ${batch.users.length} 人 key=${batch.scope}:${batch.targetId}`);
        }
      }
    } catch (err) {
      // 目录是增强能力：登记失败绝不能让这条消息丢失
      logger?.warn(`im-qqbot: 成员目录登记失败（消息照常处理）: ${err instanceof Error ? err.message : String(err)}`);
    }
    await next();
  };
}

