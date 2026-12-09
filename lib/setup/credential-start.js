/**
 * 根据凭据落盘结果选择启动方式。
 *
 * @param credentials - 扫码得到的凭据
 * @param deps - 启动依赖
 * @returns 走了哪条出路
 */
export async function startWithScannedCredentials(credentials, deps) {
    const saved = await deps.writer.saveCredentials(credentials);
    if (saved.ok) {
        // 写入 cordis.patch.yml 会触发 dsh 热更新，自动重新加载本插件。
        deps.logger.info('配置已保存，等待热更新重新加载...');
        return 'reloading';
    }
    // 注意：不写入 process.env —— resolveEnv 的 env 回退属于用户显式 export
    // 的配置语义，运行时写入会与解绑清理不对齐（解绑后 HMR 重载的新 fiber
    // 仍从 env 读到旧凭据，状态停留 bound）
    deps.logger.warn(`凭据未能持久化（${saved.error ?? '未知原因'}）—— 本次进程直接以扫码凭据启动网关，重启后需重新绑定`);
    const resolved = {
        ...deps.config,
        appId: credentials.appId,
        appSecret: credentials.appSecret,
    };
    deps.updateConfig(resolved);
    try {
        await deps.startGateway(resolved);
    }
    catch (err) {
        deps.logger.error(`网关启动失败: ${err instanceof Error ? err.message : String(err)}`);
        return 'failed';
    }
    deps.onStarted?.(credentials.appId);
    return 'started';
}
//# sourceMappingURL=credential-start.js.map