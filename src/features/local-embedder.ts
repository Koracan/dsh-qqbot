/**
 * 本地小模型嵌入器 — bge-small-zh-v1.5（ONNX，q8 ≈ 23MB）
 *
 * 用途：价值打分器的 KNN 样例投票（零 token、纯本地）。
 *
 * 依赖策略（**关键**）：
 *   `@huggingface/transformers` 放在 optionalDependencies，**动态 import**；
 *   未安装 / 模型文件缺失 / 加载失败 → 静默降级（embedder 不可用），
 *   打分器自动回落纯词法实现，功能不挂、主流程不受影响。
 *
 * 模型目录：默认 `{DSH_HOME|~/.dsh}/models/bge-small-zh`，全离线加载
 * （allowRemoteModels=false + localModelPath 指向父目录），不上传任何内容。
 *
 * bge-zh 官方口径（实测有效）：pooling 用 'cls' + normalize（不是默认 mean）；
 * 查询侧加前缀「为这个句子生成表示以用于检索相关文章：」，文档侧不加。
 */
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Logger } from '../types.ts';

/** bge-zh 官方查询前缀（只加在查询侧） */
const QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：';

/**
 * 模型资产清单（任一缺失即不可用）
 *
 * tokenizer_config.json 不可省：缺它时 transformers.js 的分词器初始化会失败
 * （表现为 `this.tokenizer is not a function`），推理直接不可用。
 */
const ASSETS = ['onnx/model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json', 'config.json'] as const;

/** 动态 import 的模块说明符（变量形式：TS 不做静态解析，未安装时运行期降级） */
const TRANSFORMERS_MODULE = '@huggingface/transformers';

/** transformers 的最小结构 */
interface TransformersLike {
  pipeline: (task: string, model: string, opts?: Record<string, unknown>) => Promise<unknown>;
  env: Record<string, unknown>;
}

type ExtractorFn = (input: string[], opts: Record<string, unknown>) => Promise<{ tolist(): number[][] }>;

/** 默认模型目录：{DSH_HOME|~/.dsh}/models/bge-small-zh */
export function defaultModelDir(): string {
  const fromEnv = process.env.DSH_HOME;
  const selected = fromEnv !== undefined && fromEnv.trim().length > 0
    ? fromEnv.trim()
    : join(homedir(), '.dsh');
  return join(selected, 'models', 'bge-small-zh');
}

/** 检查模型资产是否齐全（纯本地，不加载模型） */
export function checkModelAssets(modelDir: string): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  for (const rel of ASSETS) {
    if (!existsSync(join(modelDir, rel))) missing.push(rel);
  }
  return { ok: missing.length === 0, missing };
}

/** 嵌入器接口 */
export interface LocalEmbedder {
  /** 模型目录 */
  readonly modelDir: string;
  /** 资产是否齐全（不代表已加载） */
  available(): boolean;
  /** 查询侧嵌入（带 bge 前缀）；不可用/失败 → undefined */
  embedQuery(text: string): Promise<number[] | undefined>;
  /** 文档侧嵌入（不带前缀），批量；不可用/失败 → undefined */
  embedPassages(texts: string[]): Promise<number[][] | undefined>;
  /** 后台预热（加载模型），不阻塞调用方 */
  warmup(): void;
}

const embedders = new Map<string, LocalEmbedder>();

/** 创建（或复用）本地嵌入器；同 modelDir 只加载一次模型 */
export function createLocalEmbedder(opts: { modelDir?: string; logger?: Logger } = {}): LocalEmbedder {
  const modelDir = (opts.modelDir ?? '').trim() || defaultModelDir();
  const cached = embedders.get(modelDir);
  if (cached) return cached;

  const logger = opts.logger;
  let extractor: ExtractorFn | undefined;
  let loading: Promise<boolean> | undefined;
  let failed = false;

  async function load(): Promise<boolean> {
    if (extractor !== undefined) return true;
    if (failed) return false;
    if (loading !== undefined) return loading;

    loading = (async (): Promise<boolean> => {
      const t0 = Date.now();
      try {
        const assets = checkModelAssets(modelDir);
        if (!assets.ok) {
          throw new Error(`模型文件缺失(${assets.missing.join(', ')})`);
        }
        // 动态 import：未安装 optionalDependencies 时在此降级
        const mod = (await import(TRANSFORMERS_MODULE)) as unknown as TransformersLike;
        if (typeof mod?.pipeline !== 'function') {
          throw new Error('@huggingface/transformers 不可用');
        }
        mod.env.allowRemoteModels = false;          // 全离线，不上传任何内容
        mod.env.localModelPath = dirname(modelDir); // 指到父目录
        const name = basename(modelDir);
        extractor = (await mod.pipeline('feature-extraction', name, { dtype: 'q8' })) as ExtractorFn;
        logger?.info(`im-qqbot: 本地嵌入模型就绪: ${name} (${Date.now() - t0}ms)`);
        return true;
      } catch (err) {
        failed = true;
        logger?.warn(
          `im-qqbot: 本地嵌入模型不可用(${modelDir}): ${err instanceof Error ? err.message : String(err)} — 打分器降级为词法模式`,
        );
        return false;
      } finally {
        loading = undefined;
      }
    })();
    return loading;
  }

  async function run(texts: string[], isQuery: boolean): Promise<number[][] | undefined> {
    if (texts.length === 0) return undefined;
    if (!(await load())) return undefined;
    if (extractor === undefined) return undefined;
    try {
      const input = texts.map((t) => (isQuery ? QUERY_PREFIX + t : t));
      // bge-zh: CLS pooling + 归一化（点积即余弦）
      const out = await extractor(input, { pooling: 'cls', normalize: true });
      const arr = out.tolist();
      return Array.isArray(arr) ? arr : undefined;
    } catch (err) {
      logger?.warn(`im-qqbot: 本地嵌入推理失败: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  const embedder: LocalEmbedder = {
    modelDir,
    available: () => checkModelAssets(modelDir).ok,
    embedQuery: async (text) => (await run([text], true))?.[0],
    embedPassages: async (texts) => run(texts, false),
    warmup: () => { void load(); },
  };

  embedders.set(modelDir, embedder);
  return embedder;
}

/** 统计模型目录体积（字节），供诊断使用 */
export function modelDirBytes(modelDir: string): number {
  let bytes = 0;
  for (const rel of ASSETS) {
    try {
      bytes += statSync(join(modelDir, rel)).size;
    } catch {
      // 读不到大小不影响判定
    }
  }
  return bytes;
}
