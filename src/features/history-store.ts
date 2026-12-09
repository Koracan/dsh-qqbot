/**
 * 群历史存储共享模块
 *
 * historyBuffer 中间件需要一个跨调用可访问的 HistoryStore 实例，
 * 以便在回复完成后清空某群的历史缓存（避免下次 @ 时重复组包）。
 *
 * 图片索引：historyBuffer 在消息**到达时**就把正文记进 store，那会儿附件还没
 * 下载，本地路径不可得；所以图片另外按 (groupKey, messageId) 记一份，由附件
 * 下载中间件补写。组装上下文时按 messageId 取回，让「历史里的图」也能注入成
 * 图片块（见 transport/inbound.ts 的 sdkHistoryLines）。
 */
import { MemoryHistoryStore } from '@tencent-connect/qqbot-nodejs';
import type { HistoryStore } from '@tencent-connect/qqbot-nodejs';

/** 历史消息的图片索引（本地绝对路径，按该消息里的出现顺序） */
export interface HistoryMediaIndex {
  /** 记下某条历史消息携带的图片（重复调用覆盖） */
  attachMedia(groupKey: string, messageId: string, images: readonly string[]): void;
  /** 取回某条历史消息的图片；没有记录返回空数组 */
  mediaOf(groupKey: string, messageId: string): string[];
}

/** 图片索引最多保留的条目数（历史本身有条数上限，这里只是防无界增长） */
const MEDIA_INDEX_LIMIT = 512;

/** 索引键：groupKey 里不会出现 \u0000，拼起来无歧义 */
function mediaKey(groupKey: string, messageId: string): string {
  return `${groupKey}\u0000${messageId}`;
}

/** 带图片索引的历史存储（SDK MemoryHistoryStore 的扩展） */
class QqHistoryStore extends MemoryHistoryStore implements HistoryStore, HistoryMediaIndex {
  private readonly media = new Map<string, string[]>();

  attachMedia(groupKey: string, messageId: string, images: readonly string[]): void {
    const key = mediaKey(groupKey, messageId);
    // 重新插入以刷新 LRU 顺序
    this.media.delete(key);
    this.media.set(key, [...images]);
    while (this.media.size > MEDIA_INDEX_LIMIT) {
      const oldest = this.media.keys().next();
      if (oldest.done === true) break;
      this.media.delete(oldest.value);
    }
  }

  mediaOf(groupKey: string, messageId: string): string[] {
    return [...(this.media.get(mediaKey(groupKey, messageId)) ?? [])];
  }

  clear(groupKey: string): void {
    super.clear(groupKey);
    const prefix = `${groupKey}\u0000`;
    for (const key of [...this.media.keys()]) {
      if (key.startsWith(prefix)) this.media.delete(key);
    }
  }
}

let _store: QqHistoryStore | null = null;

/** 获取共享历史存储（单例） */
export function getHistoryStore(): QqHistoryStore {
  if (!_store) _store = new QqHistoryStore();
  return _store;
}

/** 用 appId 前缀隔离群历史（单账号下等价于 groupOpenid，保留多账号扩展） */
export function historyGroupKey(appId: string, groupId: string): string {
  return `${appId}:${groupId}`;
}

/** 清空群历史（回复后调用，避免下次 @ 时重复组包；图片索引一并清掉） */
export function clearGroupHistory(appId: string, groupId: string): void {
  _store?.clear(historyGroupKey(appId, groupId));
}

