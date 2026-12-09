/**
 * qqbot 服务契约 — 主插件提供（provide），工具入口消费（inject）
 *
 * 设计动机（要求 2）：工具**不再**由主插件在根 ctx 注册（那会污染整个宿主的
 * 每一个会话）。主插件改为提供一个能力服务 `qqbot`，工具子入口
 * （`@tencent-connect/dsh-qqbot/tools`）在 **preset scope** 内注册工具，
 * 只有声明了该 preset 的会话才看得到这些工具。
 *
 * 能力边界：
 *   - 服务只暴露「发送 / 视觉」两类宿主侧能力，工具定义本身在 tools 入口里；
 *   - 配置（vision / sendFile / cwd）由主插件持有并透出，preset 不重复配置；
 *   - 网关尚未就绪时调用会抛明确错误，而不是静默无响应。
 */
import { isAbsolute, relative, resolve } from 'node:path';
import { MEDIA_ROOT } from "../media/media-cleaner.js";
import { chunkMarkdownText } from "../transport/chunker.js";
/** 解析显式 target（"c2c:openid" / "group:openid"），非法返回 undefined */
export function parseReplyTarget(input) {
    const idx = input.indexOf(':');
    if (idx <= 0)
        return undefined;
    const scope = input.slice(0, idx);
    const targetId = input.slice(idx + 1);
    if (!targetId || (scope !== 'c2c' && scope !== 'group'))
        return undefined;
    return { scope, targetId };
}
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm']);
const VOICE_EXTS = new Set(['.mp3', '.wav', '.ogg', '.aac', '.silk', '.amr']);
/**
 * qqbot 服务的可变实现。
 *
 * 服务在主插件 `apply` 的早期就被 provide（此时网关可能还没起来），
 * 真正的发送能力在 bootstrapGateway 之后通过 attach() 挂载；
 * 未就绪时调用抛明确错误，而不是静默失败。
 */
export class QQBotServiceImpl {
    logger;
    runtime;
    currentConfig;
    constructor(config, logger) {
        this.logger = logger;
        this.currentConfig = config;
    }
    /** 当前生效配置（凭据到位后会被整体替换） */
    get config() {
        return this.currentConfig;
    }
    /** 更新配置（扫码绑定拿到凭据后调用） */
    updateConfig(config) {
        this.currentConfig = config;
    }
    /** 网关就绪后挂载运行时依赖 */
    attach(runtime) {
        this.runtime = runtime;
    }
    get ready() {
        return this.runtime !== undefined;
    }
    async sendMessage(target, content, opts) {
        const runtime = this.requireRuntime('sendMessage');
        const chunks = chunkMarkdownText(content, this.config.textChunkLimit);
        for (const chunk of chunks) {
            await runtime.textSender.sendMarkdown(target, chunk, opts);
        }
    }
    async sendMedia(target, source, opts) {
        const runtime = this.requireRuntime('sendMedia');
        const { mediaSender } = runtime;
        const ext = source.localPath.slice(source.localPath.lastIndexOf('.')).toLowerCase();
        let result;
        if (IMAGE_EXTS.has(ext)) {
            result = await mediaSender.sendImage(target, source);
        }
        else if (VIDEO_EXTS.has(ext)) {
            result = await mediaSender.sendVideo(target, source);
        }
        else if (VOICE_EXTS.has(ext)) {
            result = await mediaSender.sendVoice(target, source);
        }
        else {
            result = await mediaSender.sendFile(target, source, opts);
        }
        return {
            fileUuid: result.upload.file_uuid,
            ...(result.message?.id !== undefined ? { messageId: result.message.id } : {}),
        };
    }
    async describeImage(image, prompt, signal) {
        const runtime = this.requireRuntime('describeImage');
        const llm = runtime.resolveService?.('llm');
        const attachments = runtime.resolveService?.('attachments');
        if (!llm?.stream)
            throw new Error('qqbot_describe_image: llm 服务不可用');
        if (!attachments?.saveImage)
            throw new Error('qqbot_describe_image: attachments 服务不可用');
        // 视觉推理细节留在 media/vision-tool.ts，这里只做编排，避免循环依赖
        const { runVisionDescribe } = await import("../media/vision-tool.js");
        return runVisionDescribe({
            image,
            prompt,
            signal,
            vision: this.config.vision,
            llm,
            attachments,
        });
    }
    resolveTarget(agent) {
        if (agent === undefined || agent === null)
            return undefined;
        return this.runtime?.manager.findByAgent(agent)?.replyTarget;
    }
    requireRuntime(operation) {
        if (this.runtime === undefined) {
            this.logger.warn(`im-qqbot: ${operation} 调用时网关尚未就绪`);
            throw new Error(`im-qqbot: ${operation} 不可用（QQ 网关尚未就绪）`);
        }
        return this.runtime;
    }
}
/**
 * 解析工具的发送目标：显式 target 优先，其次当前会话（exec.agent → 会话记录）。
 *
 * 显式 target 非法时抛错（不静默回退），保证模型能知道参数写错了。
 */
export function resolveToolTarget(service, agent, explicit) {
    if (explicit !== undefined && explicit !== '') {
        const parsed = parseReplyTarget(explicit);
        if (parsed === undefined) {
            throw new Error(`target 格式错误，需要 c2c:openid 或 group:openid，收到: ${explicit}`);
        }
        return parsed;
    }
    const target = service.resolveTarget(agent);
    if (target === undefined) {
        throw new Error('无法确定发送目标，请显式传 target 参数');
    }
    return target;
}
/** 路径白名单：默认只允许 media 目录 + agent cwd，可开关 + 扩展白名单 */
export function isPathAllowed(filePath, restrictPaths, extraRoots, cwd) {
    if (!restrictPaths)
        return true;
    const roots = [MEDIA_ROOT, cwd, ...extraRoots];
    return roots.some((root) => isWithinRoot(filePath, root));
}
/** 判断 filePath 是否位于 root 目录内（含 root 本身） */
function isWithinRoot(filePath, root) {
    const rel = relative(resolve(root), filePath);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
//# sourceMappingURL=qqbot-service.js.map