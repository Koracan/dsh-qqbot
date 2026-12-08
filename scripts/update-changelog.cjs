const fs = require('node:fs');

function insert(path, anchor, block) {
  const raw = fs.readFileSync(path, 'utf8');
  const crlf = raw.includes('\r\n');
  const s = crlf ? raw.replace(/\r\n/g, '\n') : raw;
  if (!s.includes(anchor)) throw new Error(`anchor missing in ${path}`);
  const next = s.replace(anchor, block + anchor);
  fs.writeFileSync(path, crlf ? next.replace(/\n/g, '\r\n') : next);
  console.log('ok', path);
}

const zhAnchor = '## [0.5.2] - 2026-10-12';

const zhBlock = [
  '## [Unreleased]',
  '',
  '### 破坏性变更',
  '',
  '- **机器人发言与 agent 收尾 message 解耦**：agent 的收尾 message 不再自动发到 QQ，模型必须显式调用 `qqbot_send_message` 工具才会对外发言（一次回复可由多次发送组成，也可以完全不发）。`autoReply: true` 可回到旧行为。流式输出随之仅在 `autoReply: true` 时启用。',
  '- **工具不再全局注入**：插件不再在宿主根作用域注册任何 QQ 工具，改为提供能力服务 `qqbot`；`qqbot_send_message` / `qqbot_send_file` / `qqbot_describe_image` 由独立入口 `@tencent-connect/dsh-qqbot/tools` 在 **agent-preset 的 scope 内**注册 —— 只有声明了该 preset 的会话能看到它们，宿主其它会话零影响。',
  '',
  '### 新功能',
  '',
  '- **三档回复粒度**：`replyMode` 支持 `mention`（只回 @机器人的消息，默认）/ `all`（回所有消息）/ `scored`（本地打分器决定值不值得接话）。未显式设置时回落旧的 `requireMention` 开关，既有配置行为不变。',
  '- **本地打分器**：`scored` 模式下所有群消息都会先过本地打分器 —— 词法打分器恒可用；可选的 `bge-small-zh-v1.5` 本地嵌入 + KNN 样例投票做增强（置信度不足时不拦截，宁可多花 token 也别漏接）。mention 语义修正为「@了机器人必回 / @了别人扣分 / 没被 @ 不扣分」。',
  '- **完整会话历史注入**：`scored` 模式下被判定为「不值得接话」的消息留在累积缓冲里，下一次真正唤醒 agent 时把「自上次调用至今」的完整历史一并注入，上下文不断片。',
  '- **端内配置面板新增**：回复粒度分段选择、自动回复开关。',
  '',
  '### 其它',
  '',
  '- 本地嵌入模型改为 `optionalDependencies` 动态加载：未安装 / 模型缺失 / 加载失败一律静默降级为词法打分器，功能不挂、主流程不受影响；可用 `npm i --omit=optional` / `pnpm install --no-optional` 精简安装体积。',
  '- `cordis.yml` / `cordis.patch.yml` 的 agent-preset 包名更正为 `@deepseek-ai/dsh-agent-preset` + `@deepseek-ai/dsh-agent-preset-registry`，并附带声明了含 QQ 工具的 `qqbot` preset。',
  '',
  '',
].join('\n');

const enAnchor = '## [0.5.2] - 2026-10-12';

const enBlock = [
  '## [Unreleased]',
  '',
  '### Breaking changes',
  '',
  "- **Bot speech is decoupled from the agent's closing message**: the closing message is no longer delivered to QQ automatically. The model must call the `qqbot_send_message` tool explicitly to say something (one reply may consist of several sends, or of none). `autoReply: true` restores the legacy behaviour. Streaming output is enabled only together with `autoReply: true`.",
  '- **Tools are no longer injected globally**: the plugin registers no QQ tool in the host root scope any more; it provides the capability service `qqbot` instead. `qqbot_send_message` / `qqbot_send_file` / `qqbot_describe_image` are registered by the separate entry `@tencent-connect/dsh-qqbot/tools` **inside the agent preset scope** — only sessions selecting that preset see them, every other host session is untouched.',
  '',
  '### New features',
  '',
  '- **Three reply granularities**: `replyMode` supports `mention` (only answer messages that @-mention the bot, default) / `all` (answer every message) / `scored` (a local scorer decides whether the agent is worth waking up). When unset it falls back to the legacy `requireMention` switch, so existing configurations keep their behaviour.',
  '- **Local scorer**: in `scored` mode every group message goes through the local scorer — the lexical scorer is always available, the optional `bge-small-zh-v1.5` local embeddings plus KNN sample voting enhance it (a low-confidence verdict never blocks: better to spend extra tokens than to miss a message). Mention semantics fixed to "@-mentioning the bot always answers, @-mentioning somebody else is penalised, no mention is not penalised".',
  '- **Full conversation history injection**: in `scored` mode, messages judged "not worth answering" stay in the conversation buffer; the next time the agent is actually woken, the complete history since the previous call is injected so the context never breaks.',
  '- **In-app config panel**: reply-granularity segmented control and an auto-reply switch.',
  '',
  '### Misc',
  '',
  '- The local embedding model is now an optional dependency loaded through a dynamic import: a missing package, missing model files or a failed load silently degrade to the lexical scorer, so the feature never breaks the main flow. Use `npm i --omit=optional` / `pnpm install --no-optional` for a smaller footprint.',
  '- The agent-preset package names in `cordis.yml` / `cordis.patch.yml` are corrected to `@deepseek-ai/dsh-agent-preset` + `@deepseek-ai/dsh-agent-preset-registry`, together with a declared `qqbot` preset that carries the QQ tools.',
  '',
  '',
].join('\n');

insert('CHANGELOG.md', zhAnchor, zhBlock);
insert('CHANGELOG_EN.md', enAnchor, enBlock);
