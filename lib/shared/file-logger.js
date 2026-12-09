/**
 * 落盘日志 —— 把插件的 logger 同时写进文件，供事后定位掉线/异常。
 *
 * 背景：插件日志走 `ctx.logger`，在 `dsh web` 下只落到宿主的控制台窗口，
 * 掉线后再回头查什么都没有。这里包一层 Logger，调用点（gateway /
 * transport / features）完全不用改，日志同时进文件。
 *
 * 设计取舍：
 * - **同步 append**：日志量小（每条消息几行），换来写入顺序确定、崩溃前不丢尾行；
 * - **绝不影响业务**：任何写盘错误都被吞掉，只在首次失败时 warn 一次；
 * - **有界增长**：超过上限按 .1/.2 轮转，不会把磁盘写满；
 * - **时钟可对齐**：行首时间戳带本地时区偏移（+08:00），和用户看到的时钟一致。
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { inspect } from 'node:util';
import { expandHomePath, resolveDshHome } from "./utils.js";
/** 默认单文件上限（5 MB） */
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** 默认保留的轮转份数 */
export const DEFAULT_LOG_KEEP = 2;
/** 默认日志文件：`{DSH_HOME}/logs/im-qqbot.log` */
export function defaultLogFile() {
    return join(resolveDshHome(), 'logs', 'im-qqbot.log');
}
/** 解析配置里的日志路径：空 → 默认；`~` 展开；相对路径按 DSH_HOME 解析 */
export function resolveLogFile(file) {
    const raw = file?.trim();
    if (!raw)
        return defaultLogFile();
    const expanded = expandHomePath(raw);
    return isAbsolute(expanded) ? resolve(expanded) : resolve(resolveDshHome(), expanded);
}
/** 本地时间 + 时区偏移，例：`2026-10-24T16:40:12.345+08:00` */
export function formatTimestamp(date = new Date()) {
    const pad = (value, width = 2) => String(value).padStart(width, '0');
    const offsetMinutes = -date.getTimezoneOffset();
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMinutes);
    return (`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
        `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
        `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`);
}
/** 把 logger 的可变参数渲染成一行里的可见文本 */
export function formatLogArg(arg) {
    if (typeof arg === 'string')
        return arg;
    if (arg instanceof Error)
        return arg.stack ?? `${arg.name}: ${arg.message}`;
    if (arg === null)
        return 'null';
    if (arg === undefined)
        return 'undefined';
    if (typeof arg === 'object') {
        try {
            return JSON.stringify(arg);
        }
        catch {
            return inspect(arg, { depth: 3, breakLength: Infinity });
        }
    }
    return String(arg);
}
/**
 * 包装宿主 logger：写文件的同时保持原有控制台输出。
 *
 * @param base 原 logger（`ctx.logger` 或 console）
 * @param options 落盘参数
 */
export function createFileLogger(base, options = {}) {
    const file = resolveLogFile(options.file);
    const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
    const keep = Math.max(0, Math.floor(options.keep ?? DEFAULT_LOG_KEEP));
    const writeDebug = options.debug ?? false;
    let bytesWritten = -1;
    let failureReported = false;
    const reportFailure = (err) => {
        if (failureReported)
            return;
        failureReported = true;
        try {
            base.warn(`im-qqbot: 日志落盘失败（${file}），后续仅输出到控制台: ${err instanceof Error ? err.message : String(err)}`);
        }
        catch {
            /* 连 warn 都失败就只能放弃 */
        }
    };
    /** 轮转：file → file.1 → … → file.N（丢掉最旧的一份） */
    const rotate = () => {
        try {
            for (let index = keep; index >= 1; index -= 1) {
                const from = index === 1 ? file : `${file}.${index - 1}`;
                const to = `${file}.${index}`;
                if (!existsSync(from))
                    continue;
                if (index === keep)
                    rmSync(to, { force: true });
                renameSync(from, to);
            }
        }
        catch (err) {
            reportFailure(err);
        }
        bytesWritten = 0;
    };
    const write = (level, message, args) => {
        try {
            mkdirSync(dirname(file), { recursive: true });
            const extra = args.map(formatLogArg).filter((part) => part.length > 0);
            const body = `${message}${extra.length > 0 ? ` ${extra.join(' ')}` : ''}`;
            // 多行参数（典型是 Error.stack）缩进续行：既保留可读堆栈，又让每条记录
            // 以 `[时间戳]` 开头，tail/grep 时能一眼看出边界。
            const rendered = body.split('\n').map((part, index) => (index === 0 ? part : `    ${part}`)).join('\n');
            const line = `[${formatTimestamp()}] ${level.padEnd(5)} ${rendered}\n`;
            const size = Buffer.byteLength(line, 'utf8');
            if (bytesWritten < 0) {
                bytesWritten = existsSync(file) ? statSync(file).size : 0;
            }
            if (maxBytes > 0 && bytesWritten > 0 && bytesWritten + size > maxBytes) {
                rotate();
            }
            appendFileSync(file, line, 'utf8');
            bytesWritten += size;
        }
        catch (err) {
            reportFailure(err);
        }
    };
    return {
        file,
        info: (message, ...args) => {
            base.info(message, ...args);
            write('INFO', message, args);
        },
        warn: (message, ...args) => {
            base.warn(message, ...args);
            write('WARN', message, args);
        },
        error: (message, ...args) => {
            base.error(message, ...args);
            write('ERROR', message, args);
        },
        debug: (message, ...args) => {
            base.debug(message, ...args);
            if (writeDebug)
                write('DEBUG', message, args);
        },
        close: () => {
            /* 同步写，无缓冲可 flush */
        },
    };
}
//# sourceMappingURL=file-logger.js.map