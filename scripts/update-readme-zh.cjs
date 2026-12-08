const fs = require('node:fs');

const p = 'README.md';
const raw = fs.readFileSync(p, 'utf8');
const crlf = raw.includes('\r\n');
let s = raw.replace(/\r\n/g, '\n');
const orig = s;

const edits = [
  [
    '│   ├── approval-channel.ts     # approval 审批确认通道\n│   └── answer-parser.ts        # 答案解析',
    [
      '│   ├── approval-channel.ts     # approval 审批确认通道',
      '│   ├── answer-parser.ts        # 答案解析',
      '│   ├── reply-policy.ts         # 回复粒度 + 累积缓冲 + 打分器编排',
      '│   ├── value-scorer.ts         # 本地打分器（词法 + KNN）',
      '│   ├── value-samples.ts        # KNN 样例库（内置 + 用户文件）',
      '│   ├── local-embedder.ts       # bge-small-zh 本地嵌入（可选依赖）',
      '│   └── conversation-buffer.ts  # 自上次调用至今的会话累积缓冲',
    ].join('\n'),
  ],
  [
    '│   ├── vision-tool.ts          # 图片视觉理解\n│   ├── send-file-tool.ts       # 发送本地文件\n│   └── media-cleaner.ts        # 媒体 TTL 清理',
    '│   ├── vision-tool.ts          # 图片视觉理解（推理细节）\n│   └── media-cleaner.ts        # 媒体 TTL 清理',
  ],
  [
    '│   ├── inbound.ts              # QQ 入站消息 → agent.followup()',
    '│   ├── inbound.ts              # QQ 入站消息 → 打分 → agent.followup()',
  ],
  [
    '│   ├── index.ts                # 侧栏 Tab 注册 + 待绑定自动引导\n│   └── bind-page.ts             # 端内绑定页（二维码 + 状态轮询）',
    '│   ├── index.ts                # 侧栏 Tab 注册 + 待绑定自动引导\n│   ├── bind-page.ts             # 端内绑定页（二维码 + 状态轮询）\n│   └── config-panel.ts          # 配置面板（回复粒度 / 自动回复等）',
  ],
];

for (const [from, to] of edits) {
  if (!s.includes(from)) {
    console.error('anchor missing (skipped):', from.slice(0, 50));
    continue;
  }
  s = s.replace(from, to);
}

if (s === orig) throw new Error('no change');
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('ok, crlf =', crlf);
