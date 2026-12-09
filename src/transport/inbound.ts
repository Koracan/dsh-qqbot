/**
 * 入站处理器 — 经 SDK 中间件链处理后的消息 → dsh Agent followup
 *
 * 内容组装逻辑：
 * - Layer 1: userContent（文本 + 语音转录）
 * - Layer 2: quotePart（引用消息块）
 * - Layer 3: userMessage（带发送者标签）
 * - Layer 4: dynamicCtx（媒体元数据）
 * - Layer 5: agentBody（history + base 拼合）
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { classifySessionError } from '../session/errors.ts';
import type { QqInputRegistry } from './qq-input-origin.ts';
import type { SessionManager } from '../session/index.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { ChatScope, Logger, QuotedAttachment, RawAttachment, ReplyTarget } from '../types.ts';
import {
  classifyContentType,
  isVoiceContentType,
  type DownloadedFile,
  type MediaKind,
} from './attachment.ts';
import { clearGroupHistory, getHistoryStore, historyGroupKey } from '../features/history-store.ts';
import { conversationKey, type ConversationEntry } from '../features/conversation-buffer.ts';
import type { ReplyPolicy } from '../features/reply-policy.ts';
import { readMergedMessages, renderAttributedLine } from './merged-messages.ts';
import { senderLabel } from './sender.ts';
import { resolveFaceTags } from '../features/face-tags.ts';
import { ARCHIVED_SESSION_NOTICE, SESSION_BUSY_NOTICE } from '../shared/session-notice.ts';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';

// ── 类型定义 ──

interface ProcessedMessage {
  rawEventType: string;
  kind: 'c2c' | 'group';
  senderId: string;
  senderName?: string;
  content: string;
  messageId: string;
  timestamp: string;
  groupOpenid?: string;
  msgType?: number;
  attachments?: RawAttachment[];
  [key: string]: unknown;
}

interface ResolvedQuote {
  text?: string;
  entry?: { senderId?: string; content?: string };
  attachments?: QuotedAttachment[];
}

interface HistoryEntry {
  senderId: string;
  senderName?: string;
  content: string;
  timestamp: number;
  messageId: string;
}

interface MentionState {
  wasMentioned?: boolean;
}

interface MiddlewareState {
  quote?: ResolvedQuote;
  history?: HistoryEntry[];
  envelope?: string;
  mention?: MentionState;
  processedAttachments?: ProcessedAttachment[];
  downloadedFiles?: DownloadedFile[];
  downloadedQuoteFiles?: DownloadedFile[];
  [key: string]: unknown;
}

interface ProcessedAttachment {
  type: 'voice' | 'image' | 'video' | 'file' | 'unknown';
  filename?: string;
  url?: string;
  localPath?: string;
  voiceText?: string;
  voiceSource?: 'stt' | 'asr' | 'fallback';
  duration?: number;
  width?: number;
  height?: number;
  size?: number;
}

/** 图片块引用（经 dsh-llm 的 ImageBlock 间接引用附件类型，避免直接依赖 dsh-attachment） */
export type ImageAttachmentRef = Extract<ContentBlock, { type: 'image' }>['attachment'];

/**
 * 入站图片注入能力（gateway 注入；缺省 = 只给本地路径，不注入图片块）。
 *
 * 只有当前会话模型**显式声明 image 输入**时才注入：DSH 的请求装配会把「明确
 * 不支持图片」的模型降级成占位文本，但对未声明模态的模型不做兜底，图片块会
 * 一路打到适配器并报 UNSUPPORTED_CONTENT。
 */
export interface InboundImageVision {
  /** 当前会话模型是否声明了 image 输入 */
  acceptsImages(scope: ChatScope, peerId: string): Promise<boolean>;
  /** 把本地图片落进附件服务并返回引用；读不到/格式不支持/超限的会被跳过 */
  inject(paths: readonly string[]): Promise<readonly ImageAttachmentRef[]>;
}

/** 组装结果：正文 + 本轮要注入的图片（本地绝对路径，按时间先后） */
interface AssembledBody {
  text: string;
  images: string[];
}

/** 一条历史消息：渲染好的行 + 它自己携带的图片 */
interface HistoryLine {
  text: string;
  images: string[];
}

/** 正文里「带了图」的轻量标记（多张只出现一次，图片本体走图片块） */
const IMAGE_TAG = '[图片]';

// ── 主处理函数 ──

/**
 * 入站失败时的用户可见提示。
 *
 * 归档与占用都要说清"消息没有处理"并给出下一步；其余失败原因未知，
 * 只说没成功、请重发，不把内部错误文本抛给用户。
 */
export function sessionFailureReply(err: unknown): string {
  switch (classifySessionError(err)) {
    case 'session-archived':
      return ARCHIVED_SESSION_NOTICE;
    case 'session-busy':
      return SESSION_BUSY_NOTICE;
    default:
      return '⚠️ 这条消息没有处理成功，请稍后再发一次。\n'
        + '如果一直这样，可以在 DSH 里看看服务是否正常。';
  }
}

/**
 * 处理 QQ 入站消息（已经过 SDK 中间件链）
 */
export async function handleInbound(
  ctx: MiddlewareContext,
  manager: SessionManager,
  config: ImQQBotConfig,
  logger: Logger,
  policy: ReplyPolicy,
  inputs?: QqInputRegistry,
  vision?: InboundImageVision,
): Promise<void> {
  const msg = ctx.message as unknown as ProcessedMessage;
  const mwState = ctx.state as MiddlewareState;
  const { bot } = ctx;

  const scope: ChatScope = msg.kind === 'group' ? 'group' : 'c2c';
  const peerId = scope === 'group' ? (msg.groupOpenid ?? msg.senderId) : msg.senderId;

  // ── 回复粒度门控（要求 3）──
  // mention 模式沿用 SDK 的 historyBuffer；all / scored 用自建累积缓冲，
  // 让「被判定为不值得接话、因而没有进入 agent」的消息，也能出现在
  // 下次真正唤醒 agent 时的上下文里。
  const bufferKey = conversationKey(scope, peerId);
  const useSelfBuffer = policy.mode !== 'mention';
  const scorer = policy.scorer;

  // 打分只作用于群聊：私聊是一对一对话，没有「群里在闲聊」这回事
  if (useSelfBuffer && policy.mode === 'scored' && scope === 'group' && scorer !== undefined) {
    const candidates = readMergedMessages(mwState) ?? [{
      senderId: msg.senderId,
      ...(msg.senderName === undefined ? {} : { senderName: msg.senderName }),
      content: (msg.content ?? '').trim(),
      attachments: msg.attachments,
      wasMentioned: mwState.mention?.wasMentioned ?? false,
    }];

    // 连续对话状态必须按到达顺序推进：合并批次里第二个人说话，就已经打断上一轮
    const followingUp = candidates.map((entry) => policy.dialog.observeIncoming(bufferKey, entry.senderId));
    // 逐条裁决：
    // - 真 @ 一律算数：只发一张图又 @ 了机器人，也是明确在叫它（scorer.score
    //   对空正文直接返回 undefined，会把这种消息一起吞掉，所以先短路）；
    // - 只有附件、没有正文：本地无从判断，而 score() 的 undefined 恰恰是
    //   「没正文可打分」而不是「打分器坏了」——不能按未知放行，否则群里
    //   每张图片都会把 agent 叫起来；
    // - 有正文才交给打分器。
    const verdicts = await Promise.all(candidates.map(async (entry, index) => {
      if (entry.wasMentioned) return true;
      const text = (entry.content ?? '').trim();
      if (text.length === 0) return false;
      const verdict = await scorer.score({ text, followingUp: followingUp[index] === true });
      return verdict?.worth === true;
    }));
    const worth = verdicts.some(Boolean);

    if (!worth) {
      for (const entry of candidates) {
        // 纯附件消息也要在缓冲里留个记号：否则「上次唤醒至今」的历史会凭空
        // 少一张图，模型看到的是一条没有内容的行。
        const content = (entry.content ?? '').trim().length > 0
          ? entry.content
          : buildAttachmentTags(entry.attachments);
        if (content.length === 0) continue;
        policy.buffer.append(bufferKey, {
          senderId: entry.senderId,
          ...(entry.senderName === undefined ? {} : { senderName: entry.senderName }),
          content,
          timestamp: Date.now(),
          // 图片本体留给唤醒时注入（能不能注入取决于模型，见 resolveContextImages）
          images: imagePathsOfAttachments(entry.attachments, mwState.downloadedFiles),
        });
      }
      logger.info(`scored: 整批不值得接话 → 进缓冲 (n=${candidates.length}) key=${bufferKey}`);
      return;
    }
  }

  const replyTarget: ReplyTarget = {
    scope,
    targetId: peerId,
    msgId: msg.messageId,
  };

  // ── 组装 agentBody（下载结果经 mwState.downloadedFiles 提供） ──
  // 先 peek 再在真正投递后清空：组装失败（空消息）时不能把历史丢掉
  const bufferedHistory = useSelfBuffer ? policy.buffer.peek(bufferKey) : undefined;
  const groupKey = scope === 'group' && msg.groupOpenid !== undefined
    ? historyGroupKey(config.appId, msg.groupOpenid)
    : undefined;
  const assembled = assembleAgentBody(msg, mwState, scope, logger, bufferedHistory, groupKey);

  if (!assembled) return;

  if (bufferedHistory !== undefined && bufferedHistory.length > 0) {
    policy.buffer.clear(bufferKey);
  }

  logger.info(`Processing: scope=${scope} peerId=${peerId} body="${assembled.text.slice(0, 200)}"`);

  // ── 获取或创建会话 ──
  let record;
  try {
    record = await manager.getOrCreate(scope, peerId, msg.senderId, replyTarget);
  } catch (err) {
    logger.error(`ERROR creating session: ${err instanceof Error ? err.message : String(err)}`);
    // 同一会话同一种原因连续失败时只提示一次：用户刚收到过同样的说明，
    // 再刷几条只会淹没有效信息（日志仍然逐条记录）。
    const kind = classifySessionError(err);
    if (!manager.shouldNotifyFailure(scope, peerId, kind)) {
      logger.info(`failure notice suppressed (repeated ${kind}): key=${scope}:${peerId}`);
      return;
    }
    // 兜底回复：会话创建失败时告知用户，避免静默无响应
    try {
      await bot.sendMarkdown(replyTarget, sessionFailureReply(err));
    } catch (sendErr) {
      logger.error(`fallback reply failed: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`);
    }
    return;
  }

  // ── 构建 UserMessage → followup / steer ──
  const content: ContentBlock[] = [{ type: 'text' as const, text: assembled.text }];
  content.push(...await resolveContextImages(assembled.images, vision, scope, peerId, logger));

  const message = createUserMessage({
    content,
    source: { kind: 'user' as const },
  });

  // 按宿主保证跨边界不变的 Message.id 登记 QQ 入站，出站据此认领回合归属
  //（不在 source 上写非契约字段，也不在 SessionRecord 上抢标记）。
  inputs?.register(String(message.id));

  // 插话模式且任务运行中 → steer 补充到当前任务；否则 followup 开新任务
  const interject = config.messageHandlingMode === 'interrupt' && record.agent.status === 'running';

  // 群消息计入上下文后清空历史缓存（避免下次 @ 时重复组包）
  if (scope === 'group') {
    clearGroupHistory(config.appId, msg.groupOpenid ?? msg.senderId);
  }

  if (interject) {
    record.agent.steer(message);
    logger.info(`→ steer sent: key=${scope}:${peerId}`);
    return; // fire-and-forget：宿主在下一步边界消费
  }

  record.agent.followup(message);
  logger.info(`→ followup sent: key=${scope}:${peerId}`);

  // 等待 turn 收敛；排队模式下这也是并发守卫释放锁的时机
  try {
    await record.agent.whenIdle();
  } catch (err) {
    logger.warn(`whenIdle rejected: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ══════════════════════════════════════════════════════════════
// Body Assembly（5 层组装）
// ══════════════════════════════════════════════════════════════

/**
 * 组装一轮上下文 — AI 实际看到的正文 + 需要随正文注入的图片
 */
function assembleAgentBody(
  msg: ProcessedMessage,
  state: MiddlewareState,
  scope: ChatScope,
  logger: Logger,
  buffered?: ConversationEntry[],
  groupKey?: string,
): AssembledBody | null {
  const isGroup = scope === 'group';
  const wasMentioned = state.mention?.wasMentioned ?? false;

  const merged = readMergedMessages(state);
  // 合并批次：每条消息各自带署名，正文由清单渲染（survivor 的 content 已被覆盖，
  // 但更可靠的是按清单重建，避免依赖中间件改写过的字符串）
  const userContent = merged !== undefined
    ? merged.map((entry) => renderAttributedLine(entry)).join('\n')
    : buildUserContent(msg, state, logger);

  if (isEmptyMessage(userContent, msg.attachments, isGroup, wasMentioned)) return null;

  const quotePart = buildQuotePart(state.quote);
  // 合并批次每行已自带署名，不再套 survivor 的发送者标签（否则张冠李戴）
  const userMessage = merged !== undefined
    ? `${quotePart}${userContent}`
    : buildUserMessage(userContent, quotePart, msg.senderId, msg.senderName, isGroup, wasMentioned);

  const dynamicCtx = buildDynamicCtx(msg, state);

  const base = dynamicCtx ? `${dynamicCtx}${userMessage}` : userMessage;

  // 当前消息的图片：引用里的图更新（更早），排在最前面；合并时 survivor 的
  // attachments 已并入整批附件，所以这一份就是本轮全部的图。
  const currentImages = [
    ...imagePathsOfQuote(state.quote, state.downloadedQuoteFiles),
    ...imagePathsOfAttachments(msg.attachments, state.downloadedFiles),
  ];

  // 自建缓冲（all / scored）自带「自上次唤醒至今」的语义，不受 @ 约束
  if (buffered !== undefined) {
    const lines = buffered.map((entry) => historyLine(
      `[${senderLabel(entry.senderName, entry.senderId)}] ${entry.content}`,
      entry.images ?? [],
    ));
    return {
      text: wrapWithHistory(withImageTag(base, currentImages), lines.map((line) => line.text)),
      images: [...lines.flatMap((line) => line.images), ...currentImages],
    };
  }

  const historyLines = isGroup && wasMentioned ? sdkHistoryLines(state.history, groupKey) : [];
  const currentText = withImageTag(base, currentImages);
  return {
    text: wrapWithHistory(currentText, historyLines.map((line) => line.text)),
    images: [...historyLines.flatMap((line) => line.images), ...currentImages],
  };
}

/**
 * 判断消息是否为空：无文本/语音/附件，且非群聊 @。
 * 群聊被 @ 视为有效触发信号，即使内容为空也保留给 agent。
 */
function isEmptyMessage(
  userContent: string,
  attachments: RawAttachment[] | undefined,
  isGroup: boolean,
  wasMentioned: boolean,
): boolean {
  if (userContent) return false;
  if (attachments && attachments.length > 0) return false;
  if (isGroup && wasMentioned) return false;
  return true;
}

/**
 * Layer 1: 用户文本内容 + 语音转录 + 附件类型标签（媒体路径由 buildDynamicCtx 提供）
 */
function buildUserContent(msg: ProcessedMessage, state: MiddlewareState, logger: Logger): string {
  const parts: string[] = [];

  const text = (msg.content ?? '').trim();
  if (text) {
    parts.push(text);
  }

  const voiceTexts = extractVoiceTexts(msg.attachments, state.processedAttachments, logger);
  if (voiceTexts.length > 0) {
    for (const vt of voiceTexts) {
      const durationTag = vt.duration ? ` (${vt.duration}s)` : '';
      parts.push(`[Voice message${durationTag}] ${vt.text}`);
    }
  }

  // 附件类型标签（媒体路径由 buildDynamicCtx 提供，这里只提示「带了什么」）
  const attachmentTags = buildAttachmentTags(msg.attachments);
  if (attachmentTags) {
    parts.push(attachmentTags);
  }

  return parts.join('\n');
}

/**
 * Layer 2: 引用消息块
 */
function buildQuotePart(quote?: ResolvedQuote): string {
  if (!quote?.text && !quote?.entry?.content) return '';

  // 引用原文来自 QQ 推送的 msg_elements，可能带未清洗的表情标签（表情中间件
  // 只处理当前消息的 content）；这里再解析一次，避免整串 <faceType=...> 进上下文。
  const quoteText = resolveFaceTags(quote.text || quote.entry?.content || 'Original content unavailable');

  return `[Quoted message begins]\n${quoteText}\n[Quoted message ends]\n[Current message]\n`;
}

/**
 * Layer 3: 带发送者标签的用户消息
 */
function buildUserMessage(
  userContent: string,
  quotePart: string,
  senderId: string,
  senderName: string | undefined,
  isGroup: boolean,
  wasMentioned: boolean,
): string {
  if (!isGroup) {
    return `${quotePart}${userContent}`;
  }

  const mentionTag = wasMentioned ? ' (@you)' : '';
  // 用短 id：openid 整段出现在注入里既占 token 又容易让模型照抄
  const senderTag = `[${senderLabel(senderName, senderId)}]`;
  return `${quotePart}${senderTag} ${userContent}${mentionTag}`;
}

/**
 * Layer 4: 媒体元数据上下文（图片/视频/文件本地路径 + 语音 ASR + 引用附件）
 */
function buildDynamicCtx(msg: ProcessedMessage, state: MiddlewareState): string {
  const lines: string[] = [];

  if (msg.attachments && msg.attachments.length > 0) {
    const downloadedByFilename = new Map((state.downloadedFiles ?? []).map(d => [d.filename, d]));
    const voices: RawAttachment[] = [];

    // 一次遍历归类 + 生成媒体行
    for (const att of msg.attachments) {
      const kind = classifyContentType(att.content_type);
      if (kind === 'voice') {
        voices.push(att);
        continue;
      }
      const d = downloadedByFilename.get(att.filename);
      lines.push(`- ${renderMediaLine(kind, att.filename, d?.localPath, att.url, att.size)}`);
    }

    // 语音：有 ASR 文本才带文本，否则只带链接（纯文本模型无法消费音频）
    if (voices.length > 0) {
      const asrTexts = voices.map(a => a.asr_refer_text).filter(Boolean);
      if (asrTexts.length > 0) {
        lines.push(`- ASR: ${asrTexts.join(' | ')}`);
      } else {
        const urls = voices.map(a => a.url).filter(Boolean);
        if (urls.length > 0) lines.push(`- Voice: ${urls.join(', ')}`);
      }
    }
  }

  // 引用消息的附件（独立于当前消息媒体，不受上一步为空影响）
  const quoteAttachments = state.quote?.attachments;
  if (quoteAttachments && quoteAttachments.length > 0) {
    const downloadedQuote = new Map((state.downloadedQuoteFiles ?? []).map(d => [d.filename, d]));
    lines.push('[Reference attachments]');
    for (const qa of quoteAttachments) {
      const kind = classifyContentType(qa.contentType);
      const d = downloadedQuote.get(qa.filename ?? '');
      if (kind === 'voice') {
        if (qa.asrText) lines.push(`  - Voice: ${qa.asrText}`);
        continue;
      }
      lines.push(`  - ${renderMediaLine(kind, qa.filename, d?.localPath, qa.url, undefined)}`);
    }
  }

  return lines.length > 0 ? lines.join('\n') + '\n\n' : '';
}

/**
 * 渲染单个媒体附件（image/video/file）的上下文行内容，不含列表前缀。
 * 当前消息与引用消息共用，保证附件格式统一。语音不在此处理（见 buildDynamicCtx）。
 */
function renderMediaLine(
  kind: Exclude<MediaKind, 'voice'>,
  filename: string | undefined,
  localPath: string | undefined,
  url: string | undefined,
  size: number | undefined,
): string {
  switch (kind) {
    case 'image':
      return localPath
        ? `Image: ${localPath}`
        : `Image: ${url ?? filename ?? 'image'}`;
    case 'video':
      return localPath
        ? `Video: ${localPath}`
        : `Video: ${filename ?? 'video'} (download failed)`;
    case 'file':
      return localPath
        ? `File: ${localPath}`
        : `File: ${filename ?? 'file'} (${formatFileSize(size ?? 0)})`;
  }
}

/**
 * Layer 5: SDK 历史缓冲（mention 模式）→ 历史行 + 各自携带的图片
 *
 * 图片按 messageId 从历史存储的图片索引里取：historyBuffer 记录正文时附件还
 * 没下载，图片是附件中间件随后补上的（见 middleware/attachment.ts）。
 */
function sdkHistoryLines(
  history: HistoryEntry[] | undefined,
  groupKey: string | undefined,
): HistoryLine[] {
  if (history === undefined || history.length === 0) return [];
  const store = getHistoryStore();
  return history.map((entry) => {
    const name = entry.senderName ?? shortSenderId(entry.senderId);
    const images = groupKey === undefined ? [] : store.mediaOf(groupKey, entry.messageId);
    return historyLine(`[${name} (${entry.senderId})] ${entry.content}`, images);
  });
}

/** 一条历史行：内容 + 图片标记（图片本体由调用方汇总成图片块） */
function historyLine(text: string, images: readonly string[]): HistoryLine {
  return { text: withImageTag(text, images), images: [...images] };
}

/**
 * 给一行正文补「带了图」的标记。
 *
 * 只标一次：正文里已经带了 [图片]（buildAttachmentTags 生成、或缓冲里的旧内容）
 * 就不重复追加 —— 图片本体走图片块，标记只是让模型知道「这句话配了图」。
 */
function withImageTag(text: string, images: readonly string[]): string {
  if (images.length === 0 || text.includes(IMAGE_TAG)) return text;
  return text.length === 0 ? IMAGE_TAG : `${text} ${IMAGE_TAG}`;
}

/** 用已渲染好的历史行拼最终 agentBody（自建缓冲路径：不要求 @） */
function wrapWithHistory(base: string, historyLines: string[]): string {
  if (historyLines.length === 0) return base;
  return [
    '[Chat history begins]',
    ...historyLines,
    '',
    '[Chat history ends]',
    '[Current message]',
    base,
  ].join('\n');
}

// ══════════════════════════════════════════════════════════════
// 辅助函数
// ══════════════════════════════════════════════════════════════

interface VoiceText {
  text: string;
  duration?: number;
  source: 'stt' | 'asr' | 'fallback';
}

function extractVoiceTexts(
  attachments?: RawAttachment[],
  processed?: ProcessedAttachment[],
  _logger?: Logger,
): VoiceText[] {
  const results: VoiceText[] = [];

  if (processed) {
    for (const pa of processed) {
      if (pa.type === 'voice' && pa.voiceText) {
        results.push({
          text: pa.voiceText,
          duration: pa.duration,
          source: pa.voiceSource ?? 'stt',
        });
      }
    }
  }

  if (results.length === 0 && attachments) {
    for (const att of attachments) {
      if (isVoiceContentType(att.content_type) && att.asr_refer_text) {
        results.push({
          text: att.asr_refer_text.trim(),
          source: 'asr',
        });
      }
    }
  }

  return results;
}

/**
 * 附件类型标签（Layer 1 用户消息主体里的轻量提示）。
 * 只标注「带了什么类型的附件」，去重；媒体本地路径在 buildDynamicCtx 提供。
 */
function buildAttachmentTags(attachments?: RawAttachment[]): string {
  if (!attachments || attachments.length === 0) return '';

  const labels: Record<string, string> = {
    image: '[图片]',
    video: '[视频]',
    file: '[文件]',
  };

  const seen = new Set<string>();
  const tags: string[] = [];

  for (const att of attachments) {
    const kind = classifyContentType(att.content_type);
    if (kind === 'voice' || seen.has(kind)) continue;
    seen.add(kind);
    const label = labels[kind];
    if (label) tags.push(label);
  }

  return tags.join(' ');
}

/**
 * 按文件名把下载结果对回附件清单，取出图片的本地路径（按清单顺序）。
 *
 * 下载失败 / 超限 / 非图片的附件不会出现在结果里 —— 那些仍在 buildDynamicCtx
 * 的媒体行里保留 URL 兜底，不会静默丢掉。
 */
function downloadedImagePaths(
  filenames: readonly string[],
  downloaded: readonly DownloadedFile[] | undefined,
): string[] {
  if (downloaded === undefined || downloaded.length === 0) return [];
  const byFilename = new Map(downloaded.map((file) => [file.filename, file]));
  const paths: string[] = [];
  for (const filename of filenames) {
    const file = byFilename.get(filename);
    if (file !== undefined && file.contentType === 'image') paths.push(file.localPath);
  }
  return paths;
}

/** 当前消息（或合并批次）里的图片本地路径 */
function imagePathsOfAttachments(
  attachments: readonly RawAttachment[] | undefined,
  downloaded: readonly DownloadedFile[] | undefined,
): string[] {
  const filenames = (attachments ?? [])
    .filter((att) => classifyContentType(att.content_type) === 'image')
    .map((att) => att.filename);
  return downloadedImagePaths(filenames, downloaded);
}

/** 引用消息里的图片本地路径（引用附件是 camelCase 投影） */
function imagePathsOfQuote(
  quote: ResolvedQuote | undefined,
  downloaded: readonly DownloadedFile[] | undefined,
): string[] {
  const filenames = (quote?.attachments ?? [])
    .filter((att) => classifyContentType(att.contentType) === 'image' && att.filename !== undefined)
    .map((att) => att.filename as string);
  return downloadedImagePaths(filenames, downloaded);
}

/**
 * 把本轮图片注入成图片块。
 *
 * 只有模型明确声明 image 输入时才注入；否则保持现在的「本地路径提示」，让模型
 * 自己决定要不要调 qqbot_describe_image。注入失败不影响消息投递。
 */
async function resolveContextImages(
  paths: readonly string[],
  vision: InboundImageVision | undefined,
  scope: ChatScope,
  peerId: string,
  logger: Logger,
): Promise<ContentBlock[]> {
  if (vision === undefined || paths.length === 0) return [];

  // 同一张图可能被引用/转发多次：去重后保持出现顺序（先历史、后当前）
  const unique = [...new Set(paths)];
  try {
    if (!await vision.acceptsImages(scope, peerId)) {
      logger.debug(`im-qqbot: 当前模型未声明 image 输入，图片只给本地路径 key=${scope}:${peerId}`);
      return [];
    }
    const refs = await vision.inject(unique);
    if (refs.length === 0) return [];
    logger.debug(`im-qqbot: 注入图片块 ${refs.length}/${unique.length} 张 key=${scope}:${peerId}`);
    return refs.map((ref): ContentBlock => ({ type: 'image', attachment: ref }));
  } catch (err) {
    logger.warn(`im-qqbot: 图片注入失败（本轮退化为本地路径提示）: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** 发送者短标识长度（openid 前 N 位，无昵称时兜底） */
const SENDER_SHORT_ID_LEN = 8;

/** 无昵称时用 openid 前 N 位作为匿名标识 */
function shortSenderId(senderId: string): string {
  return senderId.slice(0, SENDER_SHORT_ID_LEN);
}
