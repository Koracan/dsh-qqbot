/**
 * 会话累积缓冲 — 记录「自上次唤醒 agent 至今」的会话消息
 *
 * 为什么不用 SDK 的 historyBuffer：
 *   - SDK 缓冲只保留最近 N 条，且回复后被清空 → 拿不到「自上次调用至今」的完整上下文；
 *   - 打分模式下大量消息被判定为「不值得接话」，这些消息**没有**进入 agent，
 *     但它们是后续回复必须知道的上下文。
 *
 * 生命周期：消息到达 → append；真正调用 agent 前 → drain（取出并清空）。
 * 因此 drain 出来的内容天然就是「自上次调用 agent 至今」的全部消息。
 */

/** 缓冲里的一条会话消息 */
export interface ConversationEntry {
  /** 发送者 id（openid） */
  senderId: string;
  /** 发送者昵称（缺省用 id 短前缀） */
  senderName?: string;
  /** 正文（纯文本，不含媒体上下文） */
  content: string;
  /** 时间戳（ms） */
  timestamp: number;
  /**
   * 这条消息携带的图片（本地绝对路径，按出现顺序）。
   *
   * 图片是否真能注入取决于当前模型是否声明 image 输入，见
   * transport/inbound.ts 的 resolveContextImages —— 这里只负责把「谁发的图」
   * 留住，否则被跳过（没进 agent）的消息里的图就彻底丢了。
   */
  images?: string[];
}

/** 每个 peer 的最大缓冲条数（超出丢最旧的） */
const DEFAULT_LIMIT = 200;

/** 按 peer 累积会话消息的缓冲 */
export class ConversationBuffer {
  private readonly buffers = new Map<string, ConversationEntry[]>();
  private readonly limit: number;

  public constructor(limit: number = DEFAULT_LIMIT) {
    this.limit = limit > 0 ? limit : DEFAULT_LIMIT;
  }

  /** 追加一条消息（超出上限时丢最旧的） */
  public append(key: string, entry: ConversationEntry): void {
    let list = this.buffers.get(key);
    if (list === undefined) {
      list = [];
      this.buffers.set(key, list);
    }
    list.push(entry);
    while (list.length > this.limit) list.shift();
  }

  /** 取出并清空某 peer 的全部消息（调用 agent 前用） */
  public drain(key: string): ConversationEntry[] {
    const list = this.buffers.get(key);
    if (list === undefined) return [];
    this.buffers.delete(key);
    return list;
  }

  /** 只读查看（不移除） */
  public peek(key: string): ConversationEntry[] {
    return [...(this.buffers.get(key) ?? [])];
  }

  /** 清空某 peer 的缓冲 */
  public clear(key: string): void {
    this.buffers.delete(key);
  }

  /** 某 peer 当前缓冲条数 */
  public size(key: string): number {
    return this.buffers.get(key)?.length ?? 0;
  }

  /** 清空全部 */
  public clearAll(): void {
    this.buffers.clear();
  }
}

/** 会话缓冲的键（scope + peer） */
export function conversationKey(scope: string, peerId: string): string {
  return `${scope}:${peerId}`;
}
