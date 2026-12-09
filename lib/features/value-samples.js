/**
 * KNN 样例库 — 价值打分器的「记忆库」
 *
 * 每条样例带标签 y：
 *   1 = 值得机器人接话（提问 / 求助 / @它 / 接得住的话题）
 *   0 = 不必接话（短应答 / 表情 / 群友互聊）
 *
 * 加载顺序：用户文件（JSON 数组或 JSONL）优先，文件缺失/解析失败则用内置样例。
 * 用户文件路径由配置 scorer.samplesFile 指定。
 */
import { readFileSync } from 'node:fs';
/**
 * 内置默认样例（24 正 / 24 负）—— 开箱即用，无需用户准备样例文件。
 * 用户一旦提供自己的样例文件，即以文件为准。
 */
export const DEFAULT_VALUE_SAMPLES = [
    // ── 正样例：提问 / 求助 / 报错 / 请求 ──
    { m: '帮我查下明天的天气', y: 1 },
    { m: '能帮我写个脚本吗', y: 1 },
    { m: '这个功能怎么开启啊', y: 1 },
    { m: '为什么我的机器人收不到消息', y: 1 },
    { m: '这个报错怎么解决啊', y: 1 },
    { m: '谁能帮我看看这个配置', y: 1 },
    { m: '帮我改一下配置文件里的端口', y: 1 },
    { m: '这个方案用A还是B好', y: 1 },
    { m: '请教一下这个算法怎么实现', y: 1 },
    { m: '这段代码报错了是什么原因', y: 1 },
    { m: '帮我把这段话翻译成英文', y: 1 },
    { m: '帮我总结一下这篇文章', y: 1 },
    { m: '这个图表帮我读一下', y: 1 },
    { m: '在吗', y: 1 },
    { m: '你好，有人吗', y: 1 },
    { m: '机器人在吗', y: 1 },
    { m: '这个怎么用', y: 1 },
    { m: '为什么运行不了', y: 1 },
    { m: '帮我看看这段Python哪里错了', y: 1 },
    { m: '这个库怎么安装', y: 1 },
    { m: '求个教程', y: 1 },
    { m: '这个方案有什么坑吗', y: 1 },
    { m: '帮我生成一个正则表达式', y: 1 },
    { m: '这个函数返回None是什么原因', y: 1 },
    { m: '帮我列个清单', y: 1 },
    { m: '有没有推荐的插件', y: 1 },
    { m: '帮我搜一下最近的新闻', y: 1 },
    { m: '这个文件怎么打开', y: 1 },
    { m: '请问这个字段是什么意思', y: 1 },
    // ── 负样例：应答 / 表情 / 群友互聊 ──
    { m: '哈哈哈哈', y: 0 },
    { m: '嘻嘻嘻', y: 0 },
    { m: '晚安', y: 0 },
    { m: '早', y: 0 },
    { m: '今天好冷', y: 0 },
    { m: '还好我能摩擦生热', y: 0 },
    { m: '我先去吃个饭', y: 0 },
    { m: '笑死我了', y: 0 },
    { m: '嗯嗯', y: 0 },
    { m: '好的', y: 0 },
    { m: '收到', y: 0 },
    { m: '我睡了', y: 0 },
    { m: '哦哦哦', y: 0 },
    { m: '这倒提醒我了', y: 0 },
    { m: '今天天气不错', y: 0 },
    { m: '这游戏真好玩', y: 0 },
    { m: '我刚打完一把排位，输了', y: 0 },
    { m: '明天见', y: 0 },
    { m: '🦌🦌🦌', y: 0 },
    { m: '😄', y: 0 },
    { m: '【表情: 微笑】', y: 0 },
    { m: '11点再见', y: 0 },
    { m: '要上机了家人们', y: 0 },
    { m: '小馋猫', y: 0 },
    { m: '那很美味了', y: 0 },
    { m: '你们吃了吗', y: 0 },
    { m: '我先忙去了', y: 0 },
    { m: '哈哈哈哈哈', y: 0 },
    { m: '1', y: 0 },
    { m: '?', y: 0 },
];
/**
 * 解析样例文件（JSON 数组或 JSONL）。
 *
 * 非法行跳过；整体解析失败返回 undefined（调用方回落内置样例）。
 */
export function parseSamples(raw) {
    const trimmed = raw.trim();
    if (trimmed.length === 0)
        return undefined;
    const samples = [];
    // JSON 数组
    if (trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (!Array.isArray(parsed))
                return undefined;
            for (const item of parsed) {
                const sample = normalizeSample(item);
                if (sample !== undefined)
                    samples.push(sample);
            }
            return samples.length > 0 ? samples : undefined;
        }
        catch {
            return undefined;
        }
    }
    // JSONL（每行一个对象）
    for (const line of trimmed.split(/\r?\n/)) {
        const text = line.trim();
        if (text.length === 0)
            continue;
        try {
            const sample = normalizeSample(JSON.parse(text));
            if (sample !== undefined)
                samples.push(sample);
        }
        catch {
            // 单行非法 → 跳过
        }
    }
    return samples.length > 0 ? samples : undefined;
}
/** 归一化一条样例（兼容 { m, y } 与 { text, label } 两种写法） */
function normalizeSample(item) {
    if (typeof item !== 'object' || item === null)
        return undefined;
    const record = item;
    const text = typeof record.m === 'string'
        ? record.m
        : typeof record.text === 'string'
            ? record.text
            : undefined;
    const label = typeof record.y === 'number'
        ? record.y
        : typeof record.label === 'number'
            ? record.label
            : undefined;
    if (text === undefined || label === undefined)
        return undefined;
    if (label !== 0 && label !== 1)
        return undefined;
    return { m: text, y: label };
}
/**
 * 读取样例：优先用户文件，缺失/非法则用内置默认。
 *
 * @param filePath - 用户样例文件路径（留空 → 直接用内置样例）
 * @returns 样例列表与来源标记
 */
export function loadValueSamples(filePath) {
    if (filePath !== undefined && filePath.trim().length > 0) {
        try {
            const raw = readFileSync(filePath.trim(), 'utf8');
            const parsed = parseSamples(raw);
            if (parsed !== undefined)
                return { samples: parsed, source: 'file' };
        }
        catch {
            // 读不到 / 解析失败 → 回落内置样例
        }
    }
    return { samples: DEFAULT_VALUE_SAMPLES, source: 'builtin' };
}
//# sourceMappingURL=value-samples.js.map