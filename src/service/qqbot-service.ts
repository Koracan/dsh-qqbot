/**
 * qqbot 服务契约 — 主插件提供（provide），工具入口消费（inject）
 *
 * 设计动机（要求 2）：工具**不再**由主插件在根 ctx 注册（那会污染整个宿主的
 * 每一个会话）。主插件改为提供一个能力服务 `qqbot`，工具子入口
 * （`@tencent-connect/dsh-qqbot/tools`）在 **preset scope** 内注册工具，
 * 只有声明了该 preset 的会话才看得到这些工具。
 *
 * 能力边界：
 *   - 服务只暴露「发送 / 视觉」两类宿主侧能力，工具定义本身在 tools 入口里；
 *   - 配置（vision / sendFile / cwd）由主插件持有并透出，preset 不重复配置；
 *   - 网关尚未就绪时调用会抛明确错误，而不是静默无响应。
 */
import { isAbsolute, relative, resolve } from 'node:path';
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { resolveMentionConfig, type ImQQBotConfig } from '../config.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';
import type { DshAgent, SessionManager } from '../session/index.ts';
import { MEDIA_ROOT } from '../media/media-cleaner.ts';
import { chunkMarkdownText } from '../transport/chunker.ts';
import { MENTION_ALL_PER_DAY, MentionAllQuota } from '../transport/mention-quota.ts';
import { extractMentionRefs, normalizeOutboundText, renderMentions, type ResolvedMention } from '../transport/mentions.ts';
import { getMemberDirectory, shortMemberId, type MemberDirectory } from '../features/member-directory.ts';
import { MentionError, foldMentionRef, resolveMentionTarget } from '../features/mention-targets.ts';
/** 富媒体发送结果（file_uuid + 可选消息 id） */
export interface QQBotSendResult {
  fileUuid: string;
  messageId?: string;
}

/** sendMessage 的附加选项 */
export interface SendMessageOptions {
  /** 附带的内联按钮 */
  keyboard?: InlineKeyboard;
  /** 本轮发送者 openid（群里是 member_openid）；<at:sender> 用它 */
  senderId?: string;
  /** target 是否就是当前会话：false 时没有「本轮发送者」，<at:sender> 不可用 */
  sameSession?: boolean;
}

/** 文本发送结果 */
export interface QQBotTextSendResult {
  /** 实际发出的条数（超长正文会被切分） */
  chunks: number;
  /** 本次 @ 了谁（给人看的标签；没有 @ 时为空） */
  mentions: string[];
}

/** 可被 @ 的成员（完整 openid 不出插件：模型只拿短标识与昵称） */
export interface QQBotMentionable {
  /** 短标识（openid 前 8 位） */
  id: string;
  name?: string;
  role?: string;
  isBot?: boolean;
}

/** 当前会话的可 @ 成员清单 */
export interface QQBotMentionables {
  scope: ChatScope;
  targetId: string;
  members: QQBotMentionable[];
}

/** 视觉描述结果 */
export interface QQBotImageDescription {
  text: string;
  model: string;
  image: string;
  mimeType: string;
  bytes: number;
}

/** SDK 媒体发送的返回值形状 */
export interface MediaSendResult {
  upload: { file_uuid: string };
  message?: { id?: string };
}

/** 媒体发送器最小接口（QQBot 实例适配后满足） */
export interface MediaSenderLike {
  sendImage(target: ReplyTarget, source: { localPath?: string }): Promise<MediaSendResult>;
  sendVideo(target: ReplyTarget, source: { localPath?: string }): Promise<MediaSendResult>;
  sendVoice(target: ReplyTarget, source: { localPath?: string }): Promise<MediaSendResult>;
  sendFile(target: ReplyTarget, source: { localPath?: string }, opts?: { fileName?: string }): Promise<MediaSendResult>;
}

/** 文本发送器最小接口 */
export interface TextSenderLike {
  sendMarkdown(target: ReplyTarget, content: string, opts?: { keyboard?: InlineKeyboard }): Promise<unknown>;
}

/** llm 服务最小接口 */
export interface LlmRuntimeLike {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}

/** attachments 服务最小接口 */
export interface AttachmentStoreLike {
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<unknown>;
}

/**
 * 主插件向工具入口暴露的能力服务。
 *
 * 工具入口只依赖这个接口，不依赖主插件的具体实现，也不直接触碰 ctx。
 */
export interface QQBotService {
  /** 当前生效配置（vision / sendFile / cwd 等） */
  readonly config: ImQQBotConfig;
  /** 网关是否已就绪（发送通道可用） */
  readonly ready: boolean;
  /**
   * 发送一条文本消息。
   *
   * 正文里的 `<at:...>` 占位符会就地解析成本场景可用的平台 @ 标记；解析不出来
   * （未知成员 / 重名 / @全体未开启 / 当日额度用尽）时抛 MentionError，一条都不发。
   */
  sendMessage(target: ReplyTarget, content: string, opts?: SendMessageOptions): Promise<QQBotTextSendResult>;
  /**
   * 只校验正文里的 @ 是否可解析（不发送）。
   *
   * 一次调用要发多条消息时先整体校验：一条写错就整批不发，避免「前几条已发出、
   * 后面 @ 错」的半截状态。解析失败抛 MentionError。
   */
  validateMentions(target: ReplyTarget, contents: readonly string[], opts?: SendMessageOptions): void;
  /** 发送媒体文件（按扩展名自动分发 image/video/voice/file） */
  sendMedia(target: ReplyTarget, source: { localPath: string }, opts?: { fileName?: string }): Promise<QQBotSendResult>;
  /** 视觉描述：读图 → 调视觉模型 → 返回文本 */
  describeImage(image: string, prompt: string | undefined, signal: AbortSignal): Promise<QQBotImageDescription>;
  /** 由 agent 实例定位当前会话的回复目标 */
  resolveTarget(agent: unknown): ReplyTarget | undefined;
  /** 由 agent 实例定位当前回合的发送者 openid（群里是 member_openid）；非 QQ 会话返回 undefined */
  resolveSenderId(agent: unknown): string | undefined;
  /** 当前会话里可 @ 的人（只有说过话或被 @ 过的人会被记住）；非 QQ 会话返回 undefined */
  mentionables(agent: unknown): QQBotMentionables | undefined;
}

/** 解析显式 target（"c2c:openid" / "group:openid"），非法返回 undefined */
export function parseReplyTarget(input: string): ReplyTarget | undefined {
  const idx = input.indexOf(':');
  if (idx <= 0) return undefined;
  const scope = input.slice(0, idx);
  const targetId = input.slice(idx + 1);
  if (!targetId || (scope !== 'c2c' && scope !== 'group')) return undefined;
  return { scope, targetId };
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm']);
const VOICE_EXTS = new Set(['.mp3', '.wav', '.ogg', '.aac', '.silk', '.amr']);

/** mentionables 最多回多少条（群成员可能很多，够模型挑就行） */
const MENTIONABLE_LIST_LIMIT = 100;

/** 网关就绪后注入的运行时依赖 */
export interface QQBotRuntime {
  textSender: TextSenderLike;
  mediaSender: MediaSenderLike;
  manager: SessionManager;
  /**
   * 宿主服务惰性解析（llm / attachments）。
   *
   * 用函数而不是快照：这两个服务可能晚于本插件加载，惰性取用才能拿到最新的实现。
   */
  resolveService?: (name: string) => unknown;
}

/**
 * qqbot 服务的可变实现。
 *
 * 服务在主插件 `apply` 的早期就被 provide（此时网关可能还没起来），
 * 真正的发送能力在 bootstrapGateway 之后通过 attach() 挂载；
 * 未就绪时调用抛明确错误，而不是静默失败。
 */
export class QQBotServiceImpl implements QQBotService {
  private runtime: QQBotRuntime | undefined;
  private currentConfig: ImQQBotConfig;
  /** 成员目录（入站登记中间件与这里必须用同一份） */
  private readonly directory: MemberDirectory;
  /** @全体成员 的每日额度账本 */
  private readonly mentionAllQuota: MentionAllQuota;

  public constructor(
    config: ImQQBotConfig,
    private readonly logger: Logger,
    deps: { directory?: MemberDirectory; mentionAllQuota?: MentionAllQuota } = {},
  ) {
    this.currentConfig = config;
    this.directory = deps.directory ?? getMemberDirectory();
    this.mentionAllQuota = deps.mentionAllQuota ?? new MentionAllQuota();
  }

  /** 当前生效配置（凭据到位后会被整体替换） */
  public get config(): ImQQBotConfig {
    return this.currentConfig;
  }

  /** 更新配置（扫码绑定拿到凭据后调用） */
  public updateConfig(config: ImQQBotConfig): void {
    this.currentConfig = config;
  }

  /** 网关就绪后挂载运行时依赖 */
  public attach(runtime: QQBotRuntime): void {
    this.runtime = runtime;
  }

  public get ready(): boolean {
    return this.runtime !== undefined;
  }

  public async sendMessage(
    target: ReplyTarget,
    content: string,
    opts: SendMessageOptions = {},
  ): Promise<QQBotTextSendResult> {
    const runtime = this.requireRuntime('sendMessage');
    // 先解析全部 @、再发：@ 写错时不能留下「前两条已发出」的半截状态
    const plan = this.planMentions(target, content, opts);
    const chunks = chunkMarkdownText(plan.text, this.config.textChunkLimit);
    const sendOptions = opts.keyboard === undefined ? undefined : { keyboard: opts.keyboard };
    for (const chunk of chunks) {
      await runtime.textSender.sendMarkdown(target, chunk, sendOptions);
    }
    // 发出去才算用掉当天额度（失败不该扣，否则一次网络抖动就废掉当天的机会）
    if (plan.usesAll) this.mentionAllQuota.record(target.scope, target.targetId);
    return { chunks: chunks.length, mentions: plan.labels };
  }

  public validateMentions(
    target: ReplyTarget,
    contents: readonly string[],
    opts: SendMessageOptions = {},
  ): void {
    // 不 requireRuntime：校验只碰本地目录与配置，网关没起来也能给出同样的纠错
    for (const content of contents) this.resolveMentionRefs(target, content, opts);
  }

  /**
   * 正文预处理：拒绝手写的裸标记 → 解析 `<at:...>` → 渲染成平台标记。
   *
   * 任何一步失败都抛 MentionError（面向模型的纠错文案），调用方据此中止发送。
   */
  private planMentions(
    target: ReplyTarget,
    content: string,
    opts: SendMessageOptions,
  ): { text: string; labels: string[]; usesAll: boolean } {
    const prepared = this.resolveMentionRefs(target, content, opts);
    if (prepared.resolved.size === 0) return { text: prepared.text, labels: [], usesAll: false };
    const rendered = renderMentions(prepared.text, (ref) => {
      const found = prepared.resolved.get(foldMentionRef(ref));
      if (found === undefined) throw new MentionError(`<at:${ref}> 没有解析结果（内部错误）`);
      return found;
    });
    return { text: rendered, labels: prepared.labels, usesAll: prepared.usesAll };
  }

  /** 清洗裸标记 + 解析全部 `<at:...>`（不渲染），供发送与「只校验」两条路径共用 */
  private resolveMentionRefs(
    target: ReplyTarget,
    content: string,
    opts: SendMessageOptions,
  ): { text: string; resolved: Map<string, ResolvedMention>; labels: string[]; usesAll: boolean } {
    const { text, rejected } = normalizeOutboundText(content);
    if (rejected.length > 0) {
      throw new MentionError(
        '不要手写 @ 标记：旧协议 <@id> 与 <qqbot-at-user .../> 在群里不会解析成 @（id 也跨群无效），'
        + `已拦下 ${rejected.slice(0, 3).join(' ')}；改用 <at:sender> / <at:昵称> / <at:all>`,
      );
    }

    const refs = extractMentionRefs(text);
    if (refs.length === 0) return { text, resolved: new Map(), labels: [], usesAll: false };

    const mention = resolveMentionConfig(this.config);
    if (!mention.enabled) {
      throw new MentionError('@ 功能已关闭（mention.enabled=false）：去掉正文里的 <at:...> 再发');
    }

    // <at:sender> 只在发往当前会话时成立：显式 target 到别的会话时没有「本轮发送者」
    const senderId = opts.sameSession === true ? opts.senderId : undefined;
    const resolved = new Map<string, ResolvedMention>();
    const labels: string[] = [];
    let usesAll = false;
    for (const ref of refs) {
      const parsed = resolveMentionTarget(ref, {
        directory: this.directory,
        scope: target.scope,
        targetId: target.targetId,
        senderId,
        allowOthers: mention.allowOthers,
        allowEveryone: mention.allowEveryone,
      });
      if (parsed.mention.kind === 'all') {
        this.assertAllMentionAllowed(target);
        usesAll = true;
      }
      resolved.set(foldMentionRef(ref), parsed.mention);
      labels.push(parsed.label);
    }
    return { text, resolved, labels, usesAll };
  }

  /** @全体成员 的本地额度检查（平台：每群每天 1 次，超额请求必然失败） */
  private assertAllMentionAllowed(target: ReplyTarget): void {
    if (target.scope !== 'group') {
      throw new MentionError('私聊里没有「全体成员」，把这个 @ 去掉');
    }
    if (!this.mentionAllQuota.allowed(target.scope, target.targetId)) {
      throw new MentionError(
        `今天已经在这个群里 @过全体 了（平台限制：每群每天 ${MENTION_ALL_PER_DAY} 次）；`
        + '改成 @ 具体的人，或明天再来',
      );
    }
  }

  public async sendMedia(
    target: ReplyTarget,
    source: { localPath: string },
    opts?: { fileName?: string },
  ): Promise<QQBotSendResult> {
    const runtime = this.requireRuntime('sendMedia');
    const { mediaSender } = runtime;
    const ext = source.localPath.slice(source.localPath.lastIndexOf('.')).toLowerCase();
    let result: MediaSendResult;
    if (IMAGE_EXTS.has(ext)) {
      result = await mediaSender.sendImage(target, source);
    } else if (VIDEO_EXTS.has(ext)) {
      result = await mediaSender.sendVideo(target, source);
    } else if (VOICE_EXTS.has(ext)) {
      result = await mediaSender.sendVoice(target, source);
    } else {
      result = await mediaSender.sendFile(target, source, opts);
    }
    return {
      fileUuid: result.upload.file_uuid,
      ...(result.message?.id !== undefined ? { messageId: result.message.id } : {}),
    };
  }

  public async describeImage(
    image: string,
    prompt: string | undefined,
    signal: AbortSignal,
  ): Promise<QQBotImageDescription> {
    const runtime = this.requireRuntime('describeImage');
    const llm = runtime.resolveService?.('llm') as LlmRuntimeLike | undefined;
    const attachments = runtime.resolveService?.('attachments') as AttachmentStoreLike | undefined;
    if (!llm?.stream) throw new Error('qqbot_describe_image: llm 服务不可用');
    if (!attachments?.saveImage) throw new Error('qqbot_describe_image: attachments 服务不可用');
    // 视觉推理细节留在 media/vision-tool.ts，这里只做编排，避免循环依赖
    const { runVisionDescribe } = await import('../media/vision-tool.ts');
    return runVisionDescribe({
      image,
      prompt,
      signal,
      vision: this.config.vision,
      llm,
      attachments,
    });
  }

  public resolveTarget(agent: unknown): ReplyTarget | undefined {
    if (agent === undefined || agent === null) return undefined;
    return this.runtime?.manager.findByAgent(agent as DshAgent)?.replyTarget;
  }

  public resolveSenderId(agent: unknown): string | undefined {
    return this.sessionOf(agent)?.senderId;
  }

  public mentionables(agent: unknown): QQBotMentionables | undefined {
    const session = this.sessionOf(agent);
    if (session === undefined) return undefined;
    const members = this.directory.list(session.scope, session.peerId, MENTIONABLE_LIST_LIMIT).map((member) => ({
      id: shortMemberId(member.openid),
      ...(member.name !== undefined ? { name: member.name } : {}),
      ...(member.role !== undefined ? { role: member.role } : {}),
      ...(member.isBot === true ? { isBot: true } : {}),
    }));
    return { scope: session.scope, targetId: session.peerId, members };
  }

  /** 由 agent 定位会话记录（scope / peerId / senderId）；非 QQ 会话或记录不完整返回 undefined */
  private sessionOf(agent: unknown): { scope: ChatScope; peerId: string; senderId: string } | undefined {
    if (agent === undefined || agent === null) return undefined;
    const record = this.runtime?.manager.findByAgent(agent as DshAgent);
    if (record === undefined || record === null) return undefined;
    const { scope, peerId, senderId } = record;
    if (scope !== 'group' && scope !== 'c2c') return undefined;
    if (typeof peerId !== 'string' || peerId.length === 0) return undefined;
    if (typeof senderId !== 'string' || senderId.length === 0) return undefined;
    return { scope, peerId, senderId };
  }

  private requireRuntime(operation: string): QQBotRuntime {
    if (this.runtime === undefined) {
      this.logger.warn(`im-qqbot: ${operation} 调用时网关尚未就绪`);
      throw new Error(`im-qqbot: ${operation} 不可用（QQ 网关尚未就绪）`);
    }
    return this.runtime;
  }
}

/**
 * 解析工具的发送目标：显式 target 优先，其次当前会话（exec.agent → 会话记录）。
 *
 * 显式 target 非法时抛错（不静默回退），保证模型能知道参数写错了。
 */
export function resolveToolTarget(
  service: QQBotService,
  agent: unknown,
  explicit?: string,
): ReplyTarget {
  return resolveSendTarget(service, agent, explicit).target;
}

/** 解析结果：目标 + 是否就是当前会话（决定 <at:sender> 是否可用） */
export interface ResolvedSendTarget {
  target: ReplyTarget;
  sameSession: boolean;
}

/**
 * 解析发送目标并标出「是不是当前会话」。
 *
 * 显式 target 指向别的会话时 sameSession=false：那边没有「本轮发送者」，
 * `<at:sender>` 与「本轮被 @ 的人」都无从谈起。
 */
export function resolveSendTarget(
  service: QQBotService,
  agent: unknown,
  explicit?: string,
): ResolvedSendTarget {
  const current = service.resolveTarget(agent);
  if (explicit !== undefined && explicit !== '') {
    const parsed = parseReplyTarget(explicit);
    if (parsed === undefined) {
      throw new Error(`target 格式错误，需要 c2c:openid 或 group:openid，收到: ${explicit}`);
    }
    const sameSession = current !== undefined
      && current.scope === parsed.scope
      && current.targetId === parsed.targetId;
    return { target: parsed, sameSession };
  }
  if (current === undefined) {
    throw new Error('无法确定发送目标，请显式传 target 参数');
  }
  return { target: current, sameSession: true };
}

/** 路径白名单：默认只允许 media 目录 + agent cwd，可开关 + 扩展白名单 */
export function isPathAllowed(
  filePath: string,
  restrictPaths: boolean,
  extraRoots: string[],
  cwd: string,
): boolean {
  if (!restrictPaths) return true;
  const roots = [MEDIA_ROOT, cwd, ...extraRoots];
  return roots.some((root) => isWithinRoot(filePath, root));
}

/** 判断 filePath 是否位于 root 目录内（含 root 本身） */
function isWithinRoot(filePath: string, root: string): boolean {
  const rel = relative(resolve(root), filePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
