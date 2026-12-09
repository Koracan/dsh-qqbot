/**
 * qqbot_send_file 工具 — 将本地文件发送给 QQ 用户或群
 *
 *   - 发送目标默认自动定位（exec.agent → 会话记录 → replyTarget），
 *     无需模型手动传 openid；显式 target 参数作为覆盖。
 *   - 按扩展名分发到 SDK 的 sendImage / sendVideo / sendVoice / sendFile。
 *   - 路径白名单：默认只允许访问 media 目录 + agent cwd，可开关 + 扩展白名单。
 */
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { isPathAllowed, resolveToolTarget } from "../service/qqbot-service.js";
/** 工具名（qqbot 前缀避免与其他通道的同名工具冲突） */
export const SEND_FILE_TOOL_NAME = 'qqbot_send_file';
const DESCRIPTION = 'Send a local file (image, video, voice, or generic file) to the QQ user or group '
    + 'of the current conversation. Pass the absolute path of a file that already exists on disk. '
    + 'Use this when the user asks you to deliver a generated file (chart, report, exported data, '
    + 'screenshot, etc.) or to send an existing media/file back to them.';
/** 构造 qqbot_send_file 的工具定义 */
export function createSendFileTool(service) {
    return {
        name: SEND_FILE_TOOL_NAME,
        description: DESCRIPTION,
        parameters: {
            type: 'object',
            properties: {
                file_path: {
                    type: 'string',
                    description: 'Absolute path to the local file to send (image/video/voice/generic file).',
                },
                target: {
                    type: 'string',
                    description: 'Optional send target as "c2c:openid" or "group:openid". Omit to send to the current conversation.',
                },
            },
            required: ['file_path'],
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: {
                    fileName: { type: 'string' },
                    fileSize: { type: 'integer' },
                    target: { type: 'string' },
                    fileUuid: { type: 'string' },
                    messageId: { type: 'string' },
                },
                required: ['fileName', 'fileSize', 'target', 'fileUuid'],
                additionalProperties: false,
            },
            render: (_args, value) => {
                const v = value;
                return [{ type: 'text', text: `已发送 ${v.fileName} → ${v.target}` }];
            },
        },
        async execute(args, exec) {
            const { file_path, target } = args;
            if (typeof file_path !== 'string' || file_path.length === 0) {
                throw new Error('qqbot_send_file: `file_path` must be a non-empty string');
            }
            // 1. 解析发送目标：显式 target > 当前会话（exec.agent → 会话记录）
            const replyTarget = resolveToolTarget(service, exec.agent, target);
            // 2. 校验文件 + 路径白名单（配置在执行时读，兼容凭据后到的场景）
            const config = service.config;
            const cwd = config.cwd || process.cwd();
            const absPath = resolve(file_path);
            if (!isPathAllowed(absPath, config.sendFile.restrictPaths, config.sendFile.extraRoots, cwd)) {
                throw new Error(`qqbot_send_file: file_path 不在允许的目录内: ${absPath}`);
            }
            if (!existsSync(absPath)) {
                throw new Error(`qqbot_send_file: 文件不存在: ${absPath}`);
            }
            const info = await stat(absPath);
            if (!info.isFile()) {
                throw new Error(`qqbot_send_file: 路径不是普通文件: ${absPath}`);
            }
            // 3. 发送（按扩展名分类在 qqbot 服务内完成）
            const fileName = basename(absPath);
            const result = await service.sendMedia(replyTarget, { localPath: absPath }, { fileName });
            return {
                fileName,
                fileSize: info.size,
                target: `${replyTarget.scope}:${replyTarget.targetId}`,
                fileUuid: result.fileUuid,
                ...(result.messageId !== undefined ? { messageId: result.messageId } : {}),
            };
        },
    };
}
//# sourceMappingURL=send-file-tool.js.map