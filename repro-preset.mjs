/**
 * 复现 agent preset 挂载：用宿主真实的 loader + dsh-agent-preset-registry，
 * 以 bundle patch 的 baseUrl 挂载预设，打印 registry 记录到的诊断。
 *
 * 用法: node repro-preset.mjs <baseUrl> <patch.yml> [presetRowIdPrefix]
 */
import { Context } from '@deepseek-ai/cordis';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

const HOST = 'C:/Users/korac/AppData/Local/mise/installs/npm-deepseek-ai-dsh/0.2.1-rc.2/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai';

const { default: Loader } = await import(`${HOST}/cordis-plugin-loader/lib/index.js`);
const { default: AgentPresetRegistry } = await import(`${HOST}/dsh-agent-preset-registry/lib/index.js`);

const [, , baseUrlArg, patchPath, idPrefix = 'preset-'] = process.argv;
if (!baseUrlArg || !patchPath) {
  console.error('usage: node repro-preset.mjs <baseUrl> <patch.yml> [idPrefix]');
  process.exit(2);
}

// js-yaml 不认识 !!js —— 预置成字符串（与 Loader 的求值无关，本脚本只关心行结构）
const raw = readFileSync(patchPath, 'utf8').replace(/!!js\s+/g, "'!!js ");
const patch = yaml.load(raw);
const rows = [];
for (const entry of patch) {
  if (entry.insert) rows.push(...entry.insert);
  else rows.push(entry);
}
const presetRow = rows.find((r) => String(r.id ?? '').startsWith(idPrefix));
if (!presetRow) {
  console.error('no preset row found');
  process.exit(2);
}

const root = new Context();
await root.plugin(Loader, { baseUrl: baseUrlArg.endsWith('/') ? baseUrlArg : `${baseUrlArg}/` });
root.provide('sessionProjections', { register: () => () => {} });

const registry = new AgentPresetRegistry(root, { default: presetRow.config.id });
await registry.register(presetRow.config);

const list = await registry.list();
for (const preset of list) {
  console.log('id:', preset.id);
  console.log('broken:', preset.broken ?? '(none)');
}
process.exit(0);
