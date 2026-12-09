/**
 * dsh-im-qqbot 插件配置 Schema
 */
import Schema from '@deepseek-ai/schemastery';
import { MESSAGE_HANDLING_MODES, type MessageHandlingMode } from './shared/message-handling-mode.ts';

export interface AccessControlConfig {
  /** C2C 访问模式 */
  c2cMode: 'open' | 'allowlist' | 'disabled';
  /** C2C 白名单（user openid） */
  c2cAllow: string[];
  /** 群聊访问模式 */
  groupMode: 'open' | 'allowlist' | 'disabled';
  /** QQ 斜杠命令模式，缺省所有获准接入的发送者可用 */
  commandMode?: 'open' | 'allowlist' | 'disabled';
  /** 群聊白名单（group openid） */
  groupAllow: string[];
}

export interface MediaConfig {
  /** 是否启用富媒体理解（图片/视频下载 + 工具分析） */
  enabled: boolean;
  /** 富媒体下载大小上限（MB），默认 200 */
  maxMB: number;
  /** 富媒体存活时长（小时，TTL），默认 24，0 = 永不过期 */
  ttlHours: number;
}

export interface VisionConfig {
  /** 是否启用视觉理解（qqbot_describe_image 工具） */
  enabled: boolean;
  /** 视觉模型 provider（dsh 注册的 llm adapter，如 pi-ai） */
  provider: string;
  /** 视觉模型 id（如 qwen-vl-max） */
  model: string;
  /** 默认描述 prompt（调用未显式指定时使用） */
  defaultPrompt: string;
  /** 图片字节上限，默认 10MB */
  maxBytes: number;
  /** 输出 token 上限 */
  maxTokens: number;
  /** 视觉调用超时(ms) */
  timeoutMs: number;
}

/** 附件发送配置（qqbot_send_file 工具与 present 交付物投递共用） */
export interface SendFileConfig {
  /** 是否启用路径白名单（默认 true，仅允许 media + cwd + extraRoots；关闭则任意路径） */
  restrictPaths: boolean;
  /** 额外允许访问的根目录（media 和 agent cwd 始终默认允许） */
  extraRoots: string[];
  /** 是否把 present 声明的交付文件在轮末发送到当前会话 */
  sendPresentedFiles: boolean;
  /** 单轮最多投递的交付文件数 */
  maxFiles: number;
}

/**
 * @ 提及配置（决定 qqbot_send_message 里 `<at:...>` 的能力边界）。
 *
 * 平台侧的限制同样生效：群里 @用户 只对 markdown 消息有效（本插件全部走 sendMarkdown）；
 * @全体成员 需要机器人是群管理员，且每群每天只能发 1 次。
 */
export interface MentionConfig {
  /** 是否允许模型在消息里 @ 人（关掉后正文里的 <at:...> 一律拒收，不静默丢弃） */
  enabled: boolean;
  /** 是否允许 @ 本轮发送者以外的人（关掉 = 只能 <at:sender>） */
  allowOthers: boolean;
  /** 是否允许 @全体成员（群里需机器人为管理员；本插件另按每群每天 1 次设账） */
  allowEveryone: boolean;
}

/**
 * 会话忙时新消息的处理方式（定义与枚举单一来源见 shared/message-handling-mode.ts）。
 */
export type { MessageHandlingMode } from './shared/message-handling-mode.ts';

/**
 * 非 QQ 读者输入（如桌面端续聊 QQ 会话）的回合是否主动推送到 QQ。
 * - off：不推送，回复只留在发起的界面；
 * - c2c：只推送私聊会话（默认，避免桌面上的私人操作出现在群里）；
 * - all：私聊和群聊都推送。
 */
export type ExternalTurnDelivery = 'off' | 'c2c' | 'all';

/**
 * 回复粒度。
 * - mention：只回 @机器人的群消息（历史由 SDK 的 historyBuffer 提供）
 * - all    ：回所有消息
 * - scored ：回所有消息，但先过本地打分器；分数不够就不唤醒 agent，
 *            被跳过的消息留在累积缓冲里，下次真正唤醒时作为完整上下文注入
 */
export type ReplyMode = 'mention' | 'all' | 'scored';

/** 本地打分器配置（replyMode=scored 时生效） */
export interface ScorerConfig {
  /** 是否启用打分器的 KNN 增强（关闭则退化为纯词法打分） */
  enabled: boolean;
  /** 判定阈值：score >= threshold 才值得接话 */
  threshold: number;
  /** 最低置信度，低于该值不采用 KNN 结论 */
  minConfidence: number;
  /** bge 模型目录，留空走默认目录 */
  modelDir: string;
  /** 用户样例文件，留空使用内置样例 */
  samplesFile: string;
  /** 嵌入前截断长度 */
  maxEmbedChars: number;
  /** 机器人自己的叫法（群友不打 @、只喊名字时也算被点名） */
  botNames: string[];
}

/** 日志落盘配置（dsh web 宿主控制台不可回溯，日志同时写文件） */
export interface LoggingConfig {
  /** 日志文件路径；留空 = {DSH_HOME}/logs/im-qqbot.log */
  file?: string;
  /** 单文件上限（MB），<= 0 表示不轮转 */
  maxMB: number;
  /** 保留的轮转份数 */
  keep: number;
  /** 是否把 debug 级日志也写盘 */
  debug: boolean;
}

/**
 * 解析生效的回复粒度。
 *
 * 显式 replyMode 优先；缺省时按历史语义从 requireMention 回退
 * （要求 @ = mention，不要求 = all），保证旧配置升级后行为不变。
 */
export function resolveReplyMode(config: { replyMode?: ReplyMode; requireMention?: boolean }): ReplyMode {
  const mode = config.replyMode;
  if (mode === 'mention' || mode === 'all' || mode === 'scored') return mode;
  return config.requireMention === false ? 'all' : 'mention';
}

/** @ 提及能力的缺省值（schema 之外的兜底：测试里常有只写部分字段的配置对象） */
export const DEFAULT_MENTION_CONFIG: MentionConfig = {
  enabled: true,
  allowOthers: true,
  allowEveryone: false,
};

/** 读取生效的 @ 提及配置 */
export function resolveMentionConfig(config: { mention?: MentionConfig }): MentionConfig {
  return config.mention ?? DEFAULT_MENTION_CONFIG;
}

/** 主动推送策略（定时任务等服务回合始终主动推送） */
export interface ProactiveDeliveryConfig {
  externalTurns: ExternalTurnDelivery;
}

export interface ImQQBotConfig {
  /** QQ Bot AppID */
  appId: string;
  /** QQ Bot AppSecret */
  appSecret: string;
  /** dsh LLM 提供商名称 */
  provider?: string;
  /** 模型名称 */
  model?: string;
  /** Agent preset id */
  preset?: string;
  /** Agent 工作目录（缺省 ~/.dsh-qqbot/workspace，不随宿主进程 cwd） */
  cwd?: string;
  /** 是否启用群消息 @mention 门控 */
  requireMention: boolean;
  /** 回复粒度：mention / all / scored */
  replyMode: ReplyMode;
  /**
   * 是否把 agent 的收尾 message 自动发到聊天。
   * false = 只有模型显式调用 qqbot_send_message 才对外发言。
   */
  autoReply: boolean;
  /** @ 提及能力边界（qqbot_send_message 的 <at:...>） */
  mention: MentionConfig;
  /** 群聊额外 system prompt */
  groupPrompt?: string;
  /** 私聊额外 system prompt */
  directPrompt?: string;  /** 单条消息最大长度（QQ 限制约 5000 字符） */
  textChunkLimit: number;
  /** 是否启用流式输出（群聊始终不启用） */
  streaming: boolean;
  /** 每会话最大闲置时长(ms)，超时自动回收；<=0 表示不回收 */
  sessionIdleTimeout: number;
  /** 并发队列最大长度（queue 模式：忙时缓冲合并的上限） */
  maxQueue: number;
  /** 消息处理方式：排队（当前任务结束后处理新消息）／插话（补充到当前任务） */
  messageHandlingMode: MessageHandlingMode;
  /** 处理超时(ms)，超时中断当前 turn；<=0 表示不超时 */
  processingTimeoutMs: number;
  /** 待答问题超时(ms)，超时自动拒绝并提示（ask_user_question） */
  askTimeoutMs: number;
  /** 群历史缓冲条数 */
  historyLimit: number;
  /** 访问控制 */
  access: AccessControlConfig;
  /** 是否展示工具调用成功结果（工具错误始终展示） */
  showToolResults: boolean;
  /** 调试模式 */
  debug: boolean;
  /** 富媒体理解（图片/视频） */
  media: MediaConfig;
  /** 视觉理解（qqbot_describe_image 工具，走 dsh llm + attachments） */
  vision: VisionConfig;
  /** 附件发送（qqbot_send_file 工具与交付物投递共用） */
  sendFile: SendFileConfig;
  /** 主动推送策略 */
  proactiveDelivery: ProactiveDeliveryConfig;
  /** 本地打分器（replyMode=scored 时生效） */
  scorer: ScorerConfig;
  /** 日志落盘配置 */
  logging: LoggingConfig;
}

/** 访问控制子 Schema（独立导出：config 路由的服务端校验复用） */
export const AccessControlSchema: Schema<AccessControlConfig> = Schema.object({
  c2cMode: Schema.union(['open', 'allowlist', 'disabled']).default('open').description('C2C访问模式（默认开放）'),
  commandMode: Schema.union(['open', 'allowlist', 'disabled']).default('open').description('斜杠命令模式（所有人／白名单／关闭）'),
  c2cAllow: Schema.array(Schema.string()).default([]).description('C2C白名单（QQ OpenID）'),
  groupMode: Schema.union(['open', 'allowlist', 'disabled']).default('open').description('群聊访问模式（默认开放：群自带进群门槛 + @bot 触发）'),
  groupAllow: Schema.array(Schema.string()).default([]).description('群聊白名单（群 OpenID）'),
});

export const ConfigSchema: Schema<ImQQBotConfig> = Schema.object({
  appId: Schema.string().default('').description('QQ 机器人 AppID'),
  appSecret: Schema.string().default('').description('QQ 机器人 AppSecret'),
  provider: Schema.string().description('LLM provider name'),
  model: Schema.string().description('Model name'),
  preset: Schema.string().description('Agent preset id'),
  cwd: Schema.string().description('Agent working directory (default ~/.dsh-qqbot/workspace)'),
  requireMention: Schema.boolean().default(true).description('群聊是否需要@bot触发'),
  replyMode: Schema.union(['mention', 'all', 'scored']).default('mention')
    .description('回复粒度：mention=只回@机器人的消息，all=回所有消息，scored=本地打分器决定值不值得接话'),
  autoReply: Schema.boolean().default(true)
    .description('是否把 agent 的收尾 message 自动发到聊天（false=只有显式调用 qqbot_send_message 才发言）'),
  mention: Schema.object({
    enabled: Schema.boolean().default(true).description('是否允许模型在消息里 @ 人（<at:...>）'),
    allowOthers: Schema.boolean().default(true).description('是否允许 @ 本轮发送者以外的人'),
    allowEveryone: Schema.boolean().default(false).description('是否允许 @全体成员（需机器人为群管理员，每群每天 1 次）'),
  }).default({
    enabled: true,
    allowOthers: true,
    allowEveryone: false,
  }).description('@ 提及配置'),
  groupPrompt: Schema.string().description('群聊额外system prompt'),
  directPrompt: Schema.string().description('私聊额外system prompt'),
  textChunkLimit: Schema.number().default(4500).description('单条消息最大字符数'),
  streaming: Schema.boolean().default(true).description('是否启用流式输出（群聊始终不启用）'),
  sessionIdleTimeout: Schema.number().default(30 * 60 * 1000).description('会话闲置超时(ms)，<=0 不回收'),
  maxQueue: Schema.number().default(20).description('并发队列最大长度'),
  messageHandlingMode: Schema.union(MESSAGE_HANDLING_MODES).default('queue')
    .description('消息处理方式：排队=当前任务结束后处理新消息，插话=新消息补充到当前任务'),
  processingTimeoutMs: Schema.number().default(30 * 60 * 1000).description('处理超时(ms)，超时中断当前 turn；<=0 不超时'),
  askTimeoutMs: Schema.number().default(5 * 60 * 1000).description('待答问题超时(ms)，超时自动拒绝并提示'),
  historyLimit: Schema.number().default(10).description('群历史缓冲条数'),
  access: AccessControlSchema.default({
    c2cMode: 'open',
    c2cAllow: [],
    groupMode: 'open',
    groupAllow: [],
  }).description('访问控制'),
  showToolResults: Schema.boolean().default(false).description('是否展示工具调用成功结果（错误始终展示）'),
  debug: Schema.boolean().default(false),
  media: Schema.object({
    enabled: Schema.boolean().default(true).description('是否启用富媒体理解（图片/视频下载 + 工具分析）'),
    maxMB: Schema.number().default(200).description('富媒体下载大小上限(MB)'),
    ttlHours: Schema.number().default(24).description('富媒体存活时长(小时)，0=永不过期'),
  }).default({
    enabled: true,
    maxMB: 200,
    ttlHours: 24,
  }).description('富媒体理解配置'),
  vision: Schema.object({
    enabled: Schema.boolean().default(false).description('是否启用视觉理解（qqbot_describe_image 工具）'),
    provider: Schema.string().default('').description('视觉模型 provider（dsh 注册的 llm adapter，如 pi-ai）'),
    model: Schema.string().default('').description('视觉模型 id（如 qwen-vl-max）'),
    defaultPrompt: Schema.string().default('Describe this image in detail.').description('默认描述 prompt'),
    maxBytes: Schema.number().default(10 * 1024 * 1024).description('图片字节上限'),
    maxTokens: Schema.number().default(1024).description('输出 token 上限'),
    timeoutMs: Schema.number().default(120000).description('视觉调用超时(ms)'),
  }).default({
    enabled: false,
    provider: '',
    model: '',
    defaultPrompt: 'Describe this image in detail.',
    maxBytes: 10 * 1024 * 1024,
    maxTokens: 1024,
    timeoutMs: 120000,
  }).description('视觉理解配置'),
  sendFile: Schema.object({
    restrictPaths: Schema.boolean().default(true).description('是否启用路径白名单（默认 true，仅允许 media + cwd + extraRoots）'),
    extraRoots: Schema.array(Schema.string()).default([]).description('额外允许访问的根目录'),
    sendPresentedFiles: Schema.boolean().default(true).description('是否将 present 声明的交付文件发送到当前会话'),
    maxFiles: Schema.number().default(4).description('单轮最多投递的交付文件数'),
  }).default({
    restrictPaths: true,
    extraRoots: [],
    sendPresentedFiles: true,
    maxFiles: 4,
  }).description('附件发送配置'),
  proactiveDelivery: Schema.object({
    externalTurns: Schema.union(['off', 'c2c', 'all']).default('c2c')
      .description('非 QQ 输入（如桌面续聊）的回合是否推送到 QQ：off=不推送，c2c=仅私聊，all=私聊和群聊'),
  }).default({
    externalTurns: 'c2c',
  }).description('主动推送策略（定时任务等服务回合始终推送）'),
  scorer: Schema.object({
    enabled: Schema.boolean().default(true).description('是否启用打分器的 KNN 增强（关闭则退化为纯词法打分）'),
    threshold: Schema.number().default(0.5).description('判定阈值：score >= threshold 才值得接话'),
    minConfidence: Schema.number().default(0.5).description('最低置信度，低于该值不采用 KNN 结论'),
    modelDir: Schema.string().default('').description('bge 模型目录（留空走默认目录）'),
    samplesFile: Schema.string().default('').description('用户样例文件（留空使用内置样例）'),
    maxEmbedChars: Schema.number().default(500).description('嵌入前截断长度'),
    botNames: Schema.array(Schema.string()).default([])
      .description('机器人自己的叫法（如 小鲸鱼、大肥鱼）；群友不打 @ 只喊名字时也算被点名'),
  }).default({
    enabled: true,
    threshold: 0.5,
    minConfidence: 0.5,
    modelDir: '',
    samplesFile: '',
    maxEmbedChars: 500,
    botNames: [],
  }).description('本地打分器配置（replyMode=scored 时生效）'),
  logging: Schema.object({
    file: Schema.string().default('').description('日志文件路径（留空 = {DSH_HOME}/logs/im-qqbot.log）'),
    maxMB: Schema.number().default(5).description('单文件上限(MB)，<=0 不轮转'),
    keep: Schema.number().default(2).description('保留的轮转份数'),
    debug: Schema.boolean().default(false).description('是否把 debug 级日志也写盘'),
  }).default({
    file: '',
    maxMB: 5,
    keep: 2,
    debug: false,
  }).description('日志落盘配置'),
});
