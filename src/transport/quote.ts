/**
 * 引用（回复）消息处理
 *
 * QQ 的群/单聊**回复消息**会把被引用的原文**内联在 content 前面**：
 *
 *   content = "<被引用原文>\n<自己的话>"
 *
 * 直接把 content 当成发送者的话，就会把**别人的话算到回复者头上**
 * （历史注入里表现为「消息和用户名不对应」）。
 *
 * 这里做两件事：
 *   1. stripQuotedPrefix —— 按引用原文的行数剥掉内联部分，只留自己的话；
 *   2. formatQuoteLine —— 把引用渲染成一行标记（`[引用 某人：原文]`），
 *      既保留上下文，又不会被误读成回复者自己说的话。
 */
import type { QuotedAttachment } from '../types.ts';

/** 引用信息（从 SDK 的 ResolvedQuote 投影而来） */
export interface QuoteInfo {
  /** 被引用原文（原始文本，未清洗） */
  raw?: string;
  /** 被引用原文（已按 SDK 方式拼好，可能附带 [image: x] 之类） */
  text?: string;
  /** 被引用者名字（知道才有：SDK 的 store 命中时才有） */
  author?: string;
}

/** SDK 的 ResolvedQuote 的最小投影 */
export interface QuoteStateLike {
  text?: string;
  rawContent?: string;
  source?: string;
  entry?: { content?: string; senderName?: string; senderId?: string };
  attachments?: QuotedAttachment[];
}

/** 从中间件状态里提取引用信息 */
export function quoteInfoFromState(quote: QuoteStateLike | undefined): QuoteInfo | undefined {
  if (quote === undefined) return undefined;
  if (quote.source === 'none') return undefined;
  const raw = quote.rawContent ?? quote.entry?.content;
  const text = quote.text ?? raw;
  if ((raw === undefined || raw.trim().length === 0) && (text === undefined || text.trim().length === 0)) {
    return undefined;
  }
  const author = quote.entry?.senderName;
  return {
    ...(raw !== undefined ? { raw } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(author !== undefined ? { author } : {}),
  };
}

/**
 * 去掉表情标记（原始形式 `[<face,id=1/>]` 与清洗后形式 `【表情: xxx】`），
 * 便于比较两段文本是否讲的是同一件事。
 */
function stripFaceMarks(text: string): string {
  return text
    .replace(/\[<face,id=\d+\/?>\]/g, '')
    .replace(/<faceType=[^>]*>/g, '')
    .replace(/【表情[^】]*】/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 两段文本是否「讲的是同一件事」（允许包含关系，处理清洗前后的差异） */
function looksSameText(a: string, b: string): boolean {
  if (a.length === 0 || b.length === 0) return false;
  return a === b || a.startsWith(b) || b.startsWith(a) || a.includes(b) || b.includes(a);
}

/**
 * 剥掉 content 开头内联的「被引用原文」，只留自己的话。
 *
 * 保守策略：只在「剥下来的那段确实是被引用原文」时才动手，否则原样返回 ——
 * 宁可多带一点原文，也不能把用户自己的话切掉。
 */
export function stripQuotedPrefix(content: string, quote: QuoteInfo | undefined): string {
  if (quote === undefined) return content;
  const raw = quote.raw;
  if (raw === undefined || raw.trim().length === 0) return content;

  const quotedLines = raw.split('\n');
  const contentLines = content.split('\n');
  // 内容行数不超过引用行数 → 说明内容全在引用里，保守不动
  if (contentLines.length <= quotedLines.length) return content;

  const prefix = contentLines.slice(0, quotedLines.length).join('\n');
  if (!looksSameText(stripFaceMarks(prefix), stripFaceMarks(raw))) return content;

  return contentLines.slice(quotedLines.length).join('\n').trim();
}

/**
 * 把引用渲染成一行标记：`[引用 某人：原文]`。
 *
 * 格式与角色卡里约定的「[引用 某群友：原文]」一致，模型据此判断
 * 「这句话是在对被引用的人说的」。
 */
export function formatQuoteLine(quote: QuoteInfo | undefined): string {
  if (quote === undefined) return '';
  const text = (quote.text ?? quote.raw ?? '').trim();
  if (text.length === 0) return '';
  const author = quote.author?.trim();
  return author ? `[引用 ${author}：${text}]` : `[引用：${text}]`;
}
