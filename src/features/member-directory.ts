/**
 * 成员目录 — 「这个会话里谁说过话、叫什么、openid 是多少」
 *
 * 为什么必须自己存一份：QQ 的 openid 按场景发（群里是 member_openid，私聊是
 * user_openid），同一个人的两个 id 互不通用；平台也没有「按昵称查成员」的接口。
 * 想在群里 @ 谁，只能靠「他曾经在这个群说过话 / 被人 @ 过」时记下的
 * 昵称 ↔ member_openid 对照。所以目录本质是入站消息的副产品（登记在
 * middleware/mention-directory.ts），不是权威成员名单。
 *
 * 三条硬约束：
 *   - **按会话隔离**：同名不同群绝不串。member_openid 只在本群有效，串了就是 @ 空气；
 *   - **只存内存**：重启后目录为空是正常状态。所以解析失败要给出「未知成员 + 候选
 *     名单」让模型改口，而不是抛一个它看不懂的错；
 *   - **有界**：群成员一直在变，按最近活跃度淘汰，避免长跑进程无界增长。
 */
import type { ChatScope } from '../types.ts';

/** 目录里的一条成员记录 */
export interface MentionMember {
  /** 该场景下的 openid（群聊 member_openid / 私聊 user_openid） */
  openid: string;
  /** 展示名；从没拿到过名字时缺失（用短 id 兜底） */
  name?: string;
  /** 群内角色（member / admin / owner） */
  role?: string;
  isBot?: boolean;
  /** 最近一次出现（ms） */
  lastSeen: number;
}

/** 登记输入（入站消息里的 author / mentions 条目） */
export interface MentionMemberInput {
  openid: string;
  name?: string;
  role?: string;
  isBot?: boolean;
}

/** 解析结果：成功给成员，失败给「为什么 + 候选名单」 */
export type MemberLookup =
  | { ok: true; member: MentionMember }
  | { ok: false; reason: 'empty' | 'unknown' | 'ambiguous'; candidates: string[] };

/** 单个会话最多记多少成员（超出按最久没出现的淘汰） */
const DEFAULT_MEMBERS_PER_SCOPE = 200;

/** 最多记多少个会话（超出按最久没活动的整组淘汰） */
const DEFAULT_MAX_SCOPES = 64;

/** 名字最长保留长度：这段文本会进 prompt 与候选清单 */
const MAX_NAME_CHARS = 100;

/** 解析失败时最多回几个候选，免得报错本身把上下文吃光 */
const CANDIDATE_LIMIT = 8;

/** 当短标识用的 openid 前缀长度（与 transport/sender.ts 的发送者标签一致） */
const SHORT_ID_LEN = 8;

/** openid 前缀匹配的最短长度：再短就会把不同的人认成一个 */
const MIN_ID_PREFIX = 6;

/** 目录键：与 conversationKey 同形（scope + peer），但独立定义避免层次倒挂 */
export function directoryKey(scope: ChatScope, targetId: string): string {
  return `${scope}:${targetId}`;
}

/** 非字符串 / 空白 / 超长 → undefined；否则返回压过空白并去掉零宽字符的文本 */
function cleanText(value: unknown, max = MAX_NAME_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  if (text.length === 0) return undefined;
  return text.length > max ? text.slice(0, max) : text;
}

/** 比较用的折叠形式：压空白、去零宽、小写 */
function fold(value: string): string {
  return value.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * 归一化模型给的引用：可能是昵称、完整 openid、`[张三 (1A2B3C4D…)]` 里的短标识，
 * 也可能被顺手写成了 `<at:张三>`。
 */
function normalizeRef(ref: string): string {
  return String(ref ?? '')
    .replace(/<at:([^<>]*)>/gi, '$1')
    .replace(/^@+/, '')
    .replace(/(?:…|\.{3,})$/, '')
    .trim();
}

/** 是否像 openid 前缀（纯 URL 安全字符，且够长） */
function isIdPrefix(value: string): boolean {
  return new RegExp(`^[0-9A-Za-z_-]{${MIN_ID_PREFIX},128}$`).test(value);
}

/** 成员的展示名；没有名字用短 id 兜底 */
export function memberLabel(member: MentionMember): string {
  return member.name ?? shortMemberId(member.openid);
}

/** 短标识：openid 前 8 位（与 transport/sender.ts 的发送者标签同一口径） */
export function shortMemberId(openid: string): string {
  return openid.slice(0, SHORT_ID_LEN);
}

/**
 * 候选写法：`张三(1A2B3C4D)`。短标识用前 8 位且不带省略号 —— 模型要能原样抄回来
 * 当引用（前缀匹配接受它），带上省略号只会被一起抄进去。
 */
export function formatCandidate(member: MentionMember): string {
  const shortId = shortMemberId(member.openid);
  return member.name === undefined ? shortId : `${member.name}(${shortId})`;
}

/**
 * 入站消息副产品的成员目录（按会话隔离、内存有界）。
 *
 * 不持久化是刻意的：openid 是平台标识，重启后重新从入站消息里学回来即可；把过期
 * 的对照表写盘，只会在换群/换账号后给出错误的 @ 目标。
 */
export class MemberDirectory {
  private readonly scopes = new Map<string, Map<string, MentionMember>>();
  private readonly membersPerScope: number;
  private readonly maxScopes: number;
  private readonly now: () => number;

  public constructor(options: { membersPerScope?: number; maxScopes?: number; now?: () => number } = {}) {
    this.membersPerScope = Math.max(1, options.membersPerScope ?? DEFAULT_MEMBERS_PER_SCOPE);
    this.maxScopes = Math.max(1, options.maxScopes ?? DEFAULT_MAX_SCOPES);
    this.now = options.now ?? Date.now;
  }

  /**
   * 登记一批成员（同一个人重复出现只更新，不重复占位）。
   *
   * 名字只在拿到时更新：平台偶尔不给昵称，不能因此把已知名字抹掉。
   */
  public record(scope: ChatScope, targetId: string, users: readonly MentionMemberInput[]): void {
    const updates: MentionMemberInput[] = [];
    for (const user of users) {
      const openid = cleanText(user.openid, 128);
      if (openid === undefined) continue;
      const name = cleanText(user.name);
      const role = cleanText(user.role, 16);
      updates.push({
        openid,
        ...(name !== undefined ? { name } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(user.isBot === true ? { isBot: true } : {}),
      });
    }
    if (updates.length === 0) return;

    const key = directoryKey(scope, targetId);
    let bucket = this.scopes.get(key);
    if (bucket === undefined) {
      // 新会话：先把最久没活动的旧会话淘汰掉，再占一个名额
      while (this.scopes.size >= this.maxScopes) {
        const oldest = this.scopes.keys().next();
        if (oldest.done === true) break;
        this.scopes.delete(oldest.value);
      }
      bucket = new Map<string, MentionMember>();
    } else {
      // 重新插入以刷新会话 LRU 顺序（Map 保持插入序）
      this.scopes.delete(key);
    }
    this.scopes.set(key, bucket);

    const at = this.now();
    for (const update of updates) {
      const previous = bucket.get(update.openid);
      const member: MentionMember = {
        openid: update.openid,
        ...(update.name !== undefined ? { name: update.name } : previous?.name !== undefined ? { name: previous.name } : {}),
        ...(update.role !== undefined ? { role: update.role } : previous?.role !== undefined ? { role: previous.role } : {}),
        ...(update.isBot === true || previous?.isBot === true ? { isBot: true } : {}),
        lastSeen: at,
      };
      bucket.delete(update.openid);
      bucket.set(update.openid, member);
    }

    // 超出上限：丢最久没出现的（Map 头部就是最久没动的）
    while (bucket.size > this.membersPerScope) {
      const oldest = bucket.keys().next();
      if (oldest.done === true) break;
      bucket.delete(oldest.value);
    }
  }

  /**
   * 把引用（昵称 / 完整 openid / 短标识）解析成本会话的成员。
   *
   * 顺序：完整 openid → 昵称精确匹配 → openid 前缀。解析不出来时回候选名单，
   * 由调用方拼成面向模型的纠错提示。
   */
  public resolve(scope: ChatScope, targetId: string, ref: string): MemberLookup {
    const wanted = normalizeRef(ref);
    if (wanted.length === 0) return { ok: false, reason: 'empty', candidates: [] };

    const bucket = this.scopes.get(directoryKey(scope, targetId));
    if (bucket === undefined) return { ok: false, reason: 'unknown', candidates: [] };

    const members = [...bucket.values()];
    const folded = fold(wanted);

    const byId = members.find((member) => member.openid.toLowerCase() === folded);
    if (byId !== undefined) return { ok: true, member: byId };

    const byName = members.filter((member) => member.name !== undefined && fold(member.name) === folded);
    const named = byName[0];
    if (byName.length === 1 && named !== undefined) return { ok: true, member: named };
    if (byName.length > 1) {
      return { ok: false, reason: 'ambiguous', candidates: byName.map(formatCandidate) };
    }

    if (isIdPrefix(wanted)) {
      const byPrefix = members.filter((member) => member.openid.toLowerCase().startsWith(folded));
      const prefixed = byPrefix[0];
      if (byPrefix.length === 1 && prefixed !== undefined) return { ok: true, member: prefixed };
      if (byPrefix.length > 1) {
        return { ok: false, reason: 'ambiguous', candidates: byPrefix.map(formatCandidate) };
      }
    }

    return { ok: false, reason: 'unknown', candidates: this.list(scope, targetId, CANDIDATE_LIMIT).map(formatCandidate) };
  }

  /** 本会话成员清单（最近出现的在前），供模型「先查再 @」 */
  public list(scope: ChatScope, targetId: string, limit = CANDIDATE_LIMIT): MentionMember[] {
    const bucket = this.scopes.get(directoryKey(scope, targetId));
    if (bucket === undefined) return [];
    return [...bucket.values()]
      .sort((left, right) => right.lastSeen - left.lastSeen)
      .slice(0, Math.max(0, limit))
      .map((member) => ({ ...member }));
  }

  /** 本会话记了多少人 */
  public size(scope: ChatScope, targetId: string): number {
    return this.scopes.get(directoryKey(scope, targetId))?.size ?? 0;
  }

  /** 按 openid 取单个成员（<at:sender> 解析发送者昵称用） */
  public get(scope: ChatScope, targetId: string, openid: string): MentionMember | undefined {
    const wanted = cleanText(openid, 128);
    if (wanted === undefined) return undefined;
    const bucket = this.scopes.get(directoryKey(scope, targetId));
    if (bucket === undefined) return undefined;
    const member = bucket.get(wanted) ?? [...bucket.values()].find((entry) => entry.openid.toLowerCase() === wanted.toLowerCase());
    return member === undefined ? undefined : { ...member };
  }

  /** 丢掉某个会话（换群 / 解绑账号时用） */
  public forget(scope: ChatScope, targetId: string): void {
    this.scopes.delete(directoryKey(scope, targetId));
  }

  /** 清空（账号切换：openid 命名空间整个变了，旧目录只会给出错目标） */
  public clear(): void {
    this.scopes.clear();
  }
}

let shared: MemberDirectory | undefined;

/**
 * 进程内共享目录：中间件负责登记、能力服务负责解析，必须是同一份实例。
 *
 * 与 features/history-store.ts 的共享单例同一套做法（插件没有自然的注入点）。
 */
export function getMemberDirectory(): MemberDirectory {
  if (shared === undefined) shared = new MemberDirectory();
  return shared;
}
