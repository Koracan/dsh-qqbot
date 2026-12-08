/**
 * 合并批次（author-preserving merge）
 *
 * 背景：SDK 的 `concurrencyGuard({ strategy: 'merge' })` 默认合并
 * （defaultMerge）会把同一会话里**同时到达**的多条消息揉成一条：
 *
 *   - `first.message.content = contents.join("\n")` —— 所有人的正文拼一起；
 *   - `first.message.attachments = allAttachments`  —— 附件也全并进来；
 *   - 发送者仍然取**第一条**的（survivor 就是 buffered[0]）。
 *
 * 于是「A 说的话 + B 说的话 + C 的图」会被记成 **A 说的** —— 历史注入里
 * 表现为「消息和用户名不对应」（本插件的自建会话缓冲最明显）。
 *
 * 这里换掉默认合并：把每条消息的**发送者、正文、附件、是否 @ 了机器人**
 * 都保留下来，挂到 survivor 的 state 上；正文则渲染成带署名的多行文本，
 * 让模型也能看清「谁说了什么」。
 */
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import type { ChatScope, RawAttachment } from '../types.ts';
import { senderLabel } from './sender.ts';

/** state 上挂合并清单的键 */
export const MERGED_MESSAGES_KEY = 'qqbotMergedMessages';

/** 合并批次里的一条消息（各自保留发送者） */
export interface MergedMessage {
  senderId: string;
  senderName?: string;
  /** 清洗后的正文 */
  content: string;
  /** 该消息自己的附件 */
  attachments?: RawAttachment[];
  /** 该消息是否 @ 了机器人 */
  wasMentioned: boolean;
  /** 该消息的引用信息（局部投影） */
  quote?: {
    text?: string;
    rawContent?: string;
    source?: string;
    entry?: { senderId?: string; senderName?: string; content?: string };
  };
}

/** 中间件 state 的最小投影 */
interface StateLike {
  mention?: { wasMentioned?: boolean };
  [key: string]: unknown;
}

/** 从中间件上下文里抓一条消息的「作者视角」信息 */
function capture(ctx: MiddlewareContext): MergedMessage {
  const message = ctx.message as unknown as {
    senderId: string;
    senderName?: string;
    content?: string;
    attachments?: RawAttachment[];
  };
  const state = ctx.state as StateLike;
  const quote = (state as Record<string, unknown>).quote as MergedMessage['quote'];
  return {
    senderId: message.senderId,
    ...(message.senderName !== undefined ? { senderName: message.senderName } : {}),
    content: message.content ?? '',
    ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
    wasMentioned: state.mention?.wasMentioned ?? false,
    ...(quote !== undefined ? { quote } : {}),
  };
}

/** 渲染一条消息的署名行：`[名字 (短id)] 正文` */
export function renderAttributedLine(message: MergedMessage): string {
  const body = message.content.replace(/\s*\n\s*/g, ' ⏎ ').trim();
  return body.length > 0
    ? `[${senderLabel(message.senderName, message.senderId)}] ${body}`
    : `[${senderLabel(message.senderName, message.senderId)}]`;
}

/**
 * 自定义合并：保留每条消息各自的发送者。
 *
 * 作为 `concurrencyGuard` 的 `onMerge` 使用：
 *   - survivor 仍是第一条（SDK 的机制要求），但它的 content 被换成带署名的多行文本；
 *   - 每条消息的结构化信息挂在 `state[MERGED_MESSAGES_KEY]` 上，供入站处理还原；
 *   - 附件保持「全部并入」（附件下载中间件在合并之后运行，需要看到全部附件）。
 */
export function mergePreservingAuthors(buffered: MiddlewareContext[]): MiddlewareContext {
  const survivor = buffered[0];
  if (survivor === undefined) throw new Error('mergePreservingAuthors: empty batch');
  if (buffered.length === 1) return survivor;

  const messages = buffered.map((ctx) => capture(ctx));

  // 正文渲染成带署名的多行文本（模型侧也能看清谁说了什么）
  const rendered = messages.map((m) => renderAttributedLine(m)).join('\n');
  survivor.message.content = rendered;

  // 附件全部并入（附件下载中间件在合并之后运行）
  const attachments = messages.flatMap((m) => m.attachments ?? []);
  if (attachments.length > 0) survivor.message.attachments = attachments;

  // 结构化清单挂到 state，供入站处理逐条还原
  const state = survivor.state as Record<string, unknown>;
  state[MERGED_MESSAGES_KEY] = messages;

  return survivor;
}

/** 读取合并清单（没有合并过则返回 undefined） */
export function readMergedMessages(state: unknown): MergedMessage[] | undefined {
  if (state === null || typeof state !== 'object') return undefined;
  const messages = (state as Record<string, unknown>)[MERGED_MESSAGES_KEY];
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  return messages as MergedMessage[];
}

/** 会话键（与自建缓冲一致） */
export function mergedConversationKey(scope: ChatScope, peerId: string): string {
  return `${scope}:${peerId}`;
}
