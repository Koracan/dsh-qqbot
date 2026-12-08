const fs = require('node:fs');

function patch(path, from, to) {
  const raw = fs.readFileSync(path, 'utf8');
  const crlf = raw.includes('\r\n');
  const s = crlf ? raw.replace(/\r\n/g, '\n') : raw;
  if (!s.includes(from)) throw new Error(`anchor missing in ${path}: ${from.slice(0, 60)}`);
  const next = s.replace(from, to);
  fs.writeFileSync(path, crlf ? next.replace(/\n/g, '\r\n') : next);
  console.log('ok', path);
}

patch(
  'README.md',
  '本地嵌入模型放在 `optionalDependencies` 里动态 import，**未安装 / 模型缺失 / 加载失败一律静默降级为词法打分器**，功能不挂、主流程不受影响。想要精简安装体积可用 `npm i --omit=optional` / `pnpm install --no-optional`，此时打分器自动走词法模式。',
  [
    '本地嵌入模型放在 `optionalDependencies` 里动态 import，**未安装 / 模型缺失 / 加载失败一律静默降级为词法打分器**，功能不挂、主流程不受影响。想要精简安装体积可用 `npm i --omit=optional` / `pnpm install --no-optional`，此时打分器自动走词法模式。',
    '',
    '启用 KNN 增强需要先下载本地模型（约 23MB，全离线加载）：',
    '',
    '```bash',
    'npm run download:model            # 默认装到 {DSH_HOME|~/.dsh}/models/bge-small-zh',
    'npm run download:model -- /path/to/models/bge-small-zh',
    '```',
  ].join('\n'),
);

patch(
  'README_EN.md',
  'The local embedding model is an optional dependency loaded through a dynamic import. **Missing package, missing model files or a failed load silently degrade to the lexical scorer** — the feature never breaks the main flow. Install with `npm i --omit=optional` / `pnpm install --no-optional` for a smaller footprint; the scorer then runs in lexical-only mode.',
  [
    'The local embedding model is an optional dependency loaded through a dynamic import. **Missing package, missing model files or a failed load silently degrade to the lexical scorer** — the feature never breaks the main flow. Install with `npm i --omit=optional` / `pnpm install --no-optional` for a smaller footprint; the scorer then runs in lexical-only mode.',
    '',
    'The KNN enhancement needs the local model (~23MB, loaded fully offline):',
    '',
    '```bash',
    'npm run download:model            # defaults to {DSH_HOME|~/.dsh}/models/bge-small-zh',
    'npm run download:model -- /path/to/models/bge-small-zh',
    '```',
  ].join('\n'),
);
