/**
 * 端到端模拟：preset 里的 `qqbot-tools` 行按生产方式（Loader 按 baseUrl 解析
 * 模块说明符）在 preset 作用域内挂载，工具落在该作用域，根视图看不到。
 */
import { Context } from '@deepseek-ai/cordis';
import { Loader } from '@deepseek-ai/cordis-plugin-loader';
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope';
import ToolRuntime from '@deepseek-ai/dsh-tools';

const baseUrl = 'file:///C:/Users/korac/AppData/Local/Temp/resolve-check/';

const root = new Context();
root.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} });
const tools = new ToolRuntime(root, 'tools');
root.provide('qqbot', { ready: true, config: { textChunkLimit: 4500, vision: { enabled: false }, sendFile: {} } });

const scope = createScope(root, {});
const presetKey = scopeOf(scope.ctx);

const loader = new Loader(scope.ctx.extend({ baseUrl }));
scope.ctx.provide('loader', loader);

await loader.root.update([
  { id: 'qqbot-tools', name: '@tencent-connect/dsh-qqbot/tools' },
]);

console.log('preset 视角工具:', tools.schemas(presetKey).map((s) => s.name).sort());
console.log('根视角工具:', tools.schemas().map((s) => s.name));
