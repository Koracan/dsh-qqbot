const fs = require('node:fs');

function patch(path, from, to) {
  const raw = fs.readFileSync(path, 'utf8');
  const crlf = raw.includes('\r\n');
  const s = crlf ? raw.replace(/\r\n/g, '\n') : raw;
  if (!s.includes(from)) throw new Error(`anchor missing in ${path}: ${from.slice(0, 50)}`);
  const next = s.replace(from, to);
  fs.writeFileSync(path, crlf ? next.replace(/\n/g, '\r\n') : next);
  console.log('ok', path);
}

patch(
  'README.md',
  '`scored` 模式下，被判定为「不值得接话」的消息不会唤醒 agent，但会留在会话累积缓冲里；下一次真正唤醒 agent 时，**自上次调用至今的完整会话历史**会一并注入，保证上下文不断片。',
  '`scored` 模式下，被判定为「不值得接话」的**群聊**消息不会唤醒 agent，但会留在会话累积缓冲里；下一次真正唤醒 agent 时，**自上次调用至今的完整会话历史**会一并注入，保证上下文不断片。私聊是用户直接找机器人说话，任何一条都照回。',
);

patch(
  'README_EN.md',
  'In `scored` mode a message judged "not worth answering" does not wake the agent, but it stays in the conversation buffer. The next time the agent is actually woken, the **complete history since the previous call** is injected, so the context never breaks.',
  'In `scored` mode a **group** message judged "not worth answering" does not wake the agent, but it stays in the conversation buffer. The next time the agent is actually woken, the **complete history since the previous call** is injected, so the context never breaks. Direct messages always get an answer — the user is talking to the bot.',
);
