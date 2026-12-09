/**
 * 入站图片注入 —— 把 QQ 下载下来的图片变成 dsh 的图片块
 *
 * 入站图片先由 media/attachment.ts 落盘到 ~/.dsh-qqbot/media，正文里只留本地
 * 路径。想让模型「真的看见」图片，还得把字节交给宿主的 attachments 服务
 * （attachments.saveImage → 不可变引用），再以 ImageBlock 形式放进 user 消息。
 *
 * 只在**当前会话模型显式声明 image 输入**时注入：DSH 的请求装配对「明确不支持
 * 图片」的模型会把图片块投影成占位文本，但对**未声明**模态的模型不做兜底，图片
 * 块会一路打到适配器并报 UNSUPPORTED_CONTENT。是否注入由调用方（inbound）判定，
 * 这里只负责落库与失败降级。
 *
 * 同一张图会被反复引用（转发、引用回复），落库按路径缓存：文件写入后不再变更，
 * 引用可以复用；失败不缓存，下次还能重试。
 */
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { sniffImageMediaType } from "./vision-tool.js";
/** 单张图片字节上限：与视觉工具默认一致（vision.maxBytes） */
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
/** 单轮最多注入的图片数（超出只保留最新的，避免一条消息塞进几十张图） */
const DEFAULT_MAX_IMAGES = 6;
/** 路径 → 引用的缓存上限 */
const CACHE_LIMIT = 256;
export function createImageInjector(options) {
    const { logger } = options;
    const maxBytes = options.maxBytes !== undefined && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
    const maxImages = options.maxImages !== undefined && options.maxImages > 0 ? options.maxImages : DEFAULT_MAX_IMAGES;
    const cache = new Map();
    /** 读文件 → 嗅探真实格式 → saveImage；任何失败都返回 undefined 并留痕 */
    async function save(path) {
        const store = options.resolveStore();
        if (store === undefined) {
            logger.debug('im-qqbot: attachments 服务不可用，图片块注入跳过');
            return undefined;
        }
        const info = await stat(path).catch(() => null);
        if (info === null || !info.isFile()) {
            logger.debug(`im-qqbot: 图片文件不存在，跳过注入: ${path}`);
            return undefined;
        }
        if (info.size <= 0 || info.size > maxBytes) {
            logger.warn(`im-qqbot: 图片超出注入上限（${info.size}B > ${maxBytes}B），只保留本地路径: ${basename(path)}`);
            return undefined;
        }
        const data = new Uint8Array(await readFile(path));
        const mediaType = sniffImageMediaType(data);
        if (mediaType === null) {
            // 宿主附件服务只接受 png/jpeg/webp/gif；其它格式（bmp 等）留在路径提示里
            logger.debug(`im-qqbot: 图片格式不支持图片块注入，保留本地路径: ${basename(path)}`);
            return undefined;
        }
        return await store.saveImage({ data, mediaType, name: basename(path) });
    }
    /** 按路径缓存落库结果：成功复用，失败下次重试 */
    function load(path) {
        const cached = cache.get(path);
        if (cached !== undefined)
            return cached;
        const task = save(path).then((ref) => {
            if (ref === undefined)
                cache.delete(path);
            return ref;
        }, (err) => {
            cache.delete(path);
            logger.warn(`im-qqbot: 图片落库失败（本轮只保留本地路径）: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
        });
        cache.set(path, task);
        while (cache.size > CACHE_LIMIT) {
            const oldest = cache.keys().next();
            if (oldest.done === true)
                break;
            cache.delete(oldest.value);
        }
        return task;
    }
    return {
        async inject(paths) {
            const unique = [...new Set(paths.filter((path) => path.length > 0))];
            if (unique.length === 0)
                return [];
            // 超出上限时保留最新的图片：越新越可能是模型正要接的那句话里的图
            const selected = unique.slice(-maxImages);
            if (selected.length < unique.length) {
                logger.debug(`im-qqbot: 本轮图片超过 ${maxImages} 张，只注入最新 ${selected.length} 张`);
            }
            const refs = [];
            for (const path of selected) {
                const ref = await load(path);
                if (ref !== undefined)
                    refs.push(ref);
            }
            return refs;
        },
    };
}
//# sourceMappingURL=image-context.js.map