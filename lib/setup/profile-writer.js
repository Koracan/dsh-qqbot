import { getProfileDir } from "../shared/index.js";
import { updateProfileConfig, removeCredentialsFromProfile, persistCredentialsToProfile } from "./persist.js";
/** 尽力读取宿主服务（缺失时返回 undefined，不阻断启动） */
function tryGetService(ctx, name) {
    try {
        return ctx.get(name);
    }
    catch {
        return undefined;
    }
}
/** 取本插件自己的 Loader entry（configEditor 只接受 profile 树里的行） */
function getOwnEntry(ctx) {
    const entry = ctx.fiber.entry;
    return entry !== undefined && entry?.options?.id !== undefined ? entry : undefined;
}
/**
 * 依据宿主能力创建 profile 写入器。
 *
 * @param ctx - 插件 ctx（取 configEditor 服务与本插件的 Loader entry）
 * @param logger - 日志
 * @returns 写入器
 */
export function createProfileWriter(ctx, logger) {
    const entry = getOwnEntry(ctx);
    const editor = tryGetService(ctx, 'configEditor');
    if (editor !== undefined && entry !== undefined) {
        logger.info('im-qqbot: 使用宿主 config-editor 写入 profile 配置');
        return {
            profileDir: undefined,
            async updateConfig(patch) {
                try {
                    await editor.edit(entry, (current) => {
                        const next = { ...current };
                        for (const [key, value] of Object.entries(patch)) {
                            // 凭据字段由绑定 / 解绑流程独占，配置面板不得覆盖
                            if (key === 'appId' || key === 'appSecret')
                                continue;
                            next[key] = value;
                        }
                        return next;
                    });
                    return true;
                }
                catch (err) {
                    logger.warn(`im-qqbot: 写入配置失败: ${err instanceof Error ? err.message : String(err)}`);
                    return false;
                }
            },
            async saveCredentials(credentials) {
                try {
                    await editor.edit(entry, (current) => ({
                        ...current,
                        appId: credentials.appId,
                        appSecret: credentials.appSecret,
                    }));
                    return { ok: true };
                }
                catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    logger.warn(`im-qqbot: 写入凭据失败: ${message}`);
                    return { ok: false, error: message };
                }
            },
            async removeCredentials() {
                try {
                    await editor.edit(entry, (current) => {
                        const next = { ...current };
                        delete next.appId;
                        delete next.appSecret;
                        return next;
                    });
                    return true;
                }
                catch (err) {
                    logger.warn(`im-qqbot: 移除凭据失败: ${err instanceof Error ? err.message : String(err)}`);
                    return false;
                }
            },
        };
    }
    // 旧路径：自己找 profile 目录 + 手写 patch
    // 宿主提供 profileContext（%TEMP%profiles<name> 之外的真实激活 profile）时优先用它，
    // 路径反推在链接安装（pnpm link / file:）下必然落空。
    const profileContext = tryGetService(ctx, 'profileContext');
    const profileDir = profileContext?.dir ?? getProfileDir() ?? undefined;
    if (profileDir === undefined) {
        logger.warn('im-qqbot: 未定位到 profile 目录（宿主无 config-editor 时无法持久化配置）');
    }
    return {
        profileDir,
        async updateConfig(patch) {
            if (profileDir === undefined)
                return false;
            return updateProfileConfig(patch, profileDir, logger);
        },
        async saveCredentials(credentials) {
            if (profileDir === undefined)
                return { ok: false, error: '未定位到 profile 目录' };
            return persistCredentialsToProfile(credentials, profileDir, logger)
                ? { ok: true }
                : { ok: false, error: '写入 cordis.patch.yml 失败' };
        },
        async removeCredentials() {
            if (profileDir === undefined)
                return false;
            return removeCredentialsFromProfile(profileDir, logger);
        },
    };
}
//# sourceMappingURL=profile-writer.js.map