#!/usr/bin/env node
/**
 * 下载 bge-small-zh-v1.5 本地嵌入模型（ONNX q8）
 *
 * 打分器的 KNN 增强需要这 3 个文件：
 *   onnx/model_quantized.onnx
 *   tokenizer.json
 *   config.json
 *
 * 缺任何一个 → 打分器自动降级为纯词法模式（功能不挂，主流程不受影响）。
 *
 * 用法：
 *   node scripts/download-bge-model.mjs [目标目录]
 *   # 默认目标目录：{DSH_HOME|~/.dsh}/models/bge-small-zh
 *
 * 下载源按顺序回退：hf-mirror.com（国内直连）→ huggingface.co（官方）。
 * 全部离线加载（env.allowRemoteModels=false），模型只留在本机。
 */
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

/** 模型仓库（Xenova 的 ONNX 转换版） */
const REPO = 'Xenova/bge-small-zh-v1.5';

/**
 * 需要的文件（相对模型目录）
 *
 * tokenizer_config.json 不可省：缺它时 transformers.js 的分词器初始化会失败。
 */
const FILES = ['onnx/model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json', 'config.json'];

/** 下载源（按顺序回退） */
const MIRRORS = [
  'https://hf-mirror.com',
  'https://huggingface.co',
];

/** 默认目标目录：{DSH_HOME|~/.dsh}/models/bge-small-zh */
function defaultTargetDir() {
  const fromEnv = process.env.DSH_HOME;
  const home = fromEnv !== undefined && fromEnv.trim().length > 0
    ? fromEnv.trim()
    : join(homedir(), '.dsh');
  return join(home, 'models', 'bge-small-zh');
}

/** 文件是否已存在且非空 */
async function existsNonEmpty(path) {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

/** 下载单个文件（跨镜像回退），先写临时文件再改名（避免半截文件） */
async function downloadOne(mirror, file, targetDir) {
  const url = `${mirror}/${REPO}/resolve/main/${file}`;
  const target = join(targetDir, ...file.split('/'));
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.part`;
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || response.body === null) {
    throw new Error(`HTTP ${response.status}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(temp));
  await rename(temp, target);
  return target;
}

/** 主流程 */
async function main() {
  const targetDir = resolve(process.argv[2] ?? defaultTargetDir());
  console.log(`目标目录：${targetDir}`);

  const missing = [];
  for (const file of FILES) {
    if (!(await existsNonEmpty(join(targetDir, ...file.split('/'))))) missing.push(file);
  }

  if (missing.length === 0) {
    console.log('模型文件已齐全，无需下载。');
    return;
  }

  for (const file of missing) {
    let lastError;
    let done = false;
    for (const mirror of MIRRORS) {
      try {
        console.log(`下载 ${file} … (${mirror})`);
        const path = await downloadOne(mirror, file, targetDir);
        console.log(`  ✓ ${path}`);
        done = true;
        break;
      } catch (err) {
        lastError = err;
        console.warn(`  ✗ ${mirror}：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!done) {
      console.error(`下载 ${file} 失败：${lastError instanceof Error ? lastError.message : String(lastError)}`);
      console.error('打分器将降级为纯词法模式（功能不挂，主流程不受影响）。');
      process.exitCode = 1;
      return;
    }
  }

  // 清理可能残留的临时文件
  for (const file of FILES) {
    await rm(`${join(targetDir, ...file.split('/'))}.part`, { force: true });
  }

  console.log('完成。设置 scorer.modelDir 可改用其它目录。');
}

await main();
