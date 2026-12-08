const fs = require('node:fs');

const p = 'README_EN.md';
const raw = fs.readFileSync(p, 'utf8');
const crlf = raw.includes('\r\n');
let s = raw.replace(/\r\n/g, '\n');
const orig = s;

const edits = [
  [
    '├── index.ts                    # Cordis plugin entry (async apply)',
    [
      "├── index.ts                    # Cordis plugin entry (async apply) + provide('qqbot')",
      '├── service/                    # Capability service (provided by the plugin, consumed by the tools entry)',
      '│   └── qqbot-service.ts        # qqbot service contract and implementation (send / vision)',
      '├── tools/                      # Tools entry (@tencent-connect/dsh-qqbot/tools)',
      '│   ├── index.ts                # Plugin entry: registers tools inside the preset scope',
      '│   ├── send-message-tool.ts    # qqbot_send_message (decoupled speaking)',
      '│   ├── send-file-tool.ts       # qqbot_send_file',
      '│   └── describe-image-tool.ts  # qqbot_describe_image',
    ].join('\n'),
  ],
  [
    '│   ├── inbound.ts              # QQ inbound message → agent.followup()',
    '│   ├── inbound.ts              # QQ inbound message → score → agent.followup()',
  ],
  [
    '│   ├── approval-channel.ts     # approval confirmation channel\n│   └── answer-parser.ts        # Answer parsing',
    [
      '│   ├── approval-channel.ts     # approval confirmation channel',
      '│   ├── answer-parser.ts        # Answer parsing',
      '│   ├── reply-policy.ts         # Reply granularity + conversation buffer + scorer wiring',
      '│   ├── value-scorer.ts         # Local scorer (lexical + KNN)',
      '│   ├── value-samples.ts        # KNN sample library (built-in + user file)',
      '│   ├── local-embedder.ts       # bge-small-zh local embeddings (optional dependency)',
      '│   └── conversation-buffer.ts  # Conversation history since the previous agent call',
    ].join('\n'),
  ],
  [
    '│   ├── vision-tool.ts          # Image vision understanding\n│   ├── send-file-tool.ts       # Send local files\n│   └── media-cleaner.ts        # Media TTL cleanup',
    '│   ├── vision-tool.ts          # Image vision understanding (inference details)\n│   └── media-cleaner.ts        # Media TTL cleanup',
  ],
  [
    '- **Preset support** — mount presets (toolkits, prompts, etc.) via the `agent-presets` service',
    [
      '- **Decoupled speaking** — the agent closing message is never auto-delivered; the model must call `qqbot_send_message`',
      '- **Zero-intrusion tools** — the plugin only provides a capability service; tools are declared by an agent preset inside its own scope',
      '- **Wake-up on demand** — three reply granularities; `scored` uses a local scorer to decide whether the agent is worth waking, and injects the full conversation history',
    ].join('\n'),
  ],
];

for (const [from, to] of edits) {
  if (!s.includes(from)) throw new Error(`anchor missing: ${from.slice(0, 60)}`);
  s = s.replace(from, to);
}

if (s === orig) throw new Error('no change');
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('ok, crlf =', crlf);
