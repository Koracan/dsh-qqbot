import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createFileLogger,
  defaultLogFile,
  formatLogArg,
  formatTimestamp,
  resolveLogFile,
} from './file-logger.ts';
import type { Logger } from '../types.ts';

function silentLogger(): Logger & { warns: string[] } {
  const warns: string[] = [];
  return {
    warns,
    info: vi.fn(),
    warn: vi.fn((msg: string) => { warns.push(msg); }),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

describe('formatTimestamp', () => {
  it('带本地时区偏移', () => {
    const stamp = formatTimestamp(new Date(2026, 9, 24, 16, 40, 12, 345));
    expect(stamp).toMatch(/^2026-10-24T16:40:12\.345[+-]\d{2}:\d{2}$/);
  });
});

describe('formatLogArg', () => {
  it('字符串原样、对象 JSON、错误取 stack 首行', () => {
    expect(formatLogArg('hi')).toBe('hi');
    expect(formatLogArg({ a: 1 })).toBe('{"a":1}');
    expect(formatLogArg(null)).toBe('null');
    expect(formatLogArg(new Error('boom'))).toContain('boom');
  });
});

describe('resolveLogFile', () => {
  const saved = process.env.DSH_HOME;

  beforeEach(() => {
    process.env.DSH_HOME = join(tmpdir(), 'dsh-home-for-log-test');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = saved;
  });

  it('留空落到 {DSH_HOME}/logs/im-qqbot.log', () => {
    expect(defaultLogFile()).toBe(join(process.env.DSH_HOME as string, 'logs', 'im-qqbot.log'));
    expect(resolveLogFile('')).toBe(defaultLogFile());
    expect(resolveLogFile(undefined)).toBe(defaultLogFile());
  });

  it('相对路径按 DSH_HOME 解析，绝对路径保持不变', () => {
    expect(resolveLogFile('logs/bot.log')).toBe(join(process.env.DSH_HOME as string, 'logs', 'bot.log'));
    const absolute = join(tmpdir(), 'abs', 'bot.log');
    expect(resolveLogFile(absolute)).toBe(absolute);
  });
});

describe('createFileLogger', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-qqbot-log-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('按级别写行，并保留控制台输出', () => {
    const base = silentLogger();
    const logger = createFileLogger(base, { file: join(dir, 'bot.log') });

    logger.info('starting bot', { appId: '123' });
    logger.warn('Bot disconnected (code=1000), reconnecting...');
    logger.error('gateway exploded', new Error('boom'));

    const text = readFileSync(join(dir, 'bot.log'), 'utf8');
    const lines = text.trimEnd().split('\n');

    // 两条单行记录 + 一条带堆栈的记录（续行缩进，仍以时间戳行开头）
    expect(lines[0]).toContain('INFO');
    expect(lines[0]).toContain('starting bot');
    expect(lines[0]).toContain('{"appId":"123"}');
    expect(lines[1]).toContain('WARN');
    expect(lines[1]).toContain('reconnecting');
    expect(lines[2]).toContain('ERROR');
    expect(lines[2]).toContain('gateway exploded');
    expect(lines[3]).toMatch(/^ {4}/);
    expect(base.info).toHaveBeenCalledTimes(1);
    expect(base.warn).toHaveBeenCalledTimes(1);
    expect(base.error).toHaveBeenCalledTimes(1);
  });

  it('debug 默认不落盘，显式开启后落盘', () => {
    const off = createFileLogger(silentLogger(), { file: join(dir, 'off.log') });
    off.debug('detail');
    // 无任何写盘 → 文件根本不创建
    expect(existsSync(join(dir, 'off.log'))).toBe(false);

    const on = createFileLogger(silentLogger(), { file: join(dir, 'on.log'), debug: true });
    on.debug('detail');
    expect(readFileSync(join(dir, 'on.log'), 'utf8')).toContain('DEBUG');
  });

  it('超过上限轮转，保留 keep 份', () => {
    const file = join(dir, 'rotate.log');
    const logger = createFileLogger(silentLogger(), { file, maxBytes: 120, keep: 2 });
    for (let i = 0; i < 12; i += 1) logger.info(`line-${i}-xxxxxxxxxxxxxxxxxxxxxxxx`);

    expect(readdirSync(dir).sort()).toEqual(['rotate.log', 'rotate.log.1', 'rotate.log.2']);
    // 最新内容在活动文件里
    expect(readFileSync(file, 'utf8')).toContain('line-11');
    // 最旧的已经被丢弃
    expect(readFileSync(file, 'utf8')).not.toContain('line-0-');
  });

  it('写盘失败只 warn 一次，绝不抛给业务', () => {
    const base = silentLogger();
    // 路径本身是个目录 → appendFileSync 必失败
    const logger = createFileLogger(base, { file: dir });

    expect(() => logger.info('a')).not.toThrow();
    expect(() => logger.info('b')).not.toThrow();
    expect(base.warns).toHaveLength(1);
    expect(base.warns[0]).toContain('日志落盘失败');
  });

  it('已有文件按当前大小续写（不覆盖历史）', () => {
    const file = join(dir, 'append.log');
    writeFileSync(file, 'old line\n', 'utf8');
    const logger = createFileLogger(silentLogger(), { file });
    logger.info('new line');

    const text = readFileSync(file, 'utf8');
    expect(text.startsWith('old line\n')).toBe(true);
    expect(text).toContain('new line');
    expect(existsSync(file)).toBe(true);
  });
});
