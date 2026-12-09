/**
 * QQ 表情标签 → 可读文本
 *
 * QQ 官方机器人把用户发的表情内联在 content 里（两种形态）：
 *
 *   新格式（私聊 / 群聊）：<faceType=1,faceId="3",ext="eyJ0ZXh0Ijoi5Y+R5ZGGIn0="）
 *   旧格式（频道 / 历史遗留）：[<face,id=12/>]
 *
 * 表情的**名字**只在 ext 里：base64 → JSON → {"text":"发疯"}。QQ 侧不给图片、
 * 也不给 id→名字对照表，系统表情拿不到原图；名字缺失时这条表情在语义上就是空
 * 的——丢掉，不要注入「未知表情」这种占位符（模型会把占位符当成真实内容）。
 *
 * 表情包 / 商城表情是另一回事：它们同时作为图片附件下发（attachments），图片由
 * media/attachment.ts 落盘后按图片块注入上下文，见 media/image-context.ts。
 */

/** 注入文本的表情标记（与既有 prompt / 打分样例保持同一形态） */
export const FACE_LABEL_PREFIX = '【表情: ';
export const FACE_LABEL_SUFFIX = '】';

/** ext 里可能承载名字的字段（不同表情类型/版本用不同的键） */
const NAME_FIELDS = [
  'text', 'faceName', 'face_name', 'name', 'desc', 'description',
  'title', 'summary', 'emoji', 'faceText', 'content',
] as const;

/** 名字长度上限：这条文本会进上下文，过长的只能是脏数据 */
const MAX_NAME_CHARS = 32;

/** 旧格式表情标签（频道 / 历史遗留；先于新格式替换，免得被当成裸标签） */
const OLD_FACE_TAG = /\[<face,id=\d+\/?>]/g;
/** 新格式表情标签的候选片段：容忍属性顺序与额外属性（ext 的 base64 里不会出现 '>'） */
const FACE_TAG_CANDIDATE = /<face[^>]*>/gi;
/** 只有带 faceType / ext 的才是真正的表情标签，其余 `<...>` 原样放行 */
const FACE_TAG_SHAPE = /faceType\s*=\s*\d+|ext\s*=\s*"/i;
/** 表情标签里的 ext 属性 */
const EXT_ATTR = /ext\s*=\s*"([^"]*)"/;

/** 统一的表情标记文本 */
export function formatFaceLabel(name: string): string {
  return `${FACE_LABEL_PREFIX}${name}${FACE_LABEL_SUFFIX}`;
}

/** base64 → UTF-8 JSON；解码失败返回 undefined（不抛） */
function decodeExtPayload(ext: string | undefined): unknown {
  if (ext === undefined || ext.length === 0) return undefined;
  // QQ 的 base64 偶尔带 URL-safe 字符或缺 padding，先归一化再解
  const normalized = ext.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = normalized.length % 4;
  const padded = padLength === 0 ? normalized : normalized + '='.repeat(4 - padLength);
  try {
    const decoded = Buffer.from(padded, 'base64').toString('utf8').trim();
    if (decoded.length === 0) return undefined;
    return JSON.parse(decoded) as unknown;
  } catch {
    return undefined;
  }
}

/** 名字归一化：去空白、去外层括号、限长；空值/非字符串返回 undefined */
function normalizeFaceName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let name = value.replace(/\s+/g, ' ').trim();
  // ext 里有时自带一层方括号（"[满头问号]"），去掉外层，避免出现【表情: [满头问号]】
  for (const [open, close] of [['[', ']'], ['【', '】'], ['(', ')']] as const) {
    if (name.length > open.length + close.length && name.startsWith(open) && name.endsWith(close)) {
      name = name.slice(open.length, name.length - close.length).trim();
    }
  }
  if (name.length === 0) return undefined;
  return name.length > MAX_NAME_CHARS ? name.slice(0, MAX_NAME_CHARS) : name;
}

/**
 * 从表情标签的 ext（base64 JSON）里取名字。
 *
 * 取不到时返回 undefined —— 调用方据此丢弃整条标签，而不是写占位符。
 */
export function faceNameFromExt(ext: string | undefined): string | undefined {
  const payload = decodeExtPayload(ext);
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  for (const field of NAME_FIELDS) {
    const name = normalizeFaceName(record[field]);
    if (name !== undefined) return name;
  }
  return undefined;
}

/** 单个表情标签 → 标记文本；解不出名字返回 undefined */
function faceLabelOfTag(tag: string): string | undefined {
  const ext = EXT_ATTR.exec(tag)?.[1];
  const name = faceNameFromExt(ext);
  return name === undefined ? undefined : formatFaceLabel(name);
}

/**
 * 把 content 里的表情标签换成可读文本。
 *
 * @param onUnresolved 解不出名字的标签（含旧格式）回调，供调用方按 debug 级别留痕；
 *   这些标签会被整段移除，不留在正文里。
 */
export function resolveFaceTags(
  content: string,
  onUnresolved?: (tag: string) => void,
): string {
  if (content.length === 0 || !content.includes('<face')) return content;

  const next = content
    .replace(OLD_FACE_TAG, (tag) => {
      // 旧格式只有数字 id，QQ 不提供 id→名字，无从还原 → 丢弃
      onUnresolved?.(tag);
      return '';
    })
    .replace(FACE_TAG_CANDIDATE, (tag) => {
      if (!FACE_TAG_SHAPE.test(tag)) return tag;
      const label = faceLabelOfTag(tag);
      if (label === undefined) onUnresolved?.(tag);
      return label ?? '';
    });

  // 表情被整段移除后可能留下连续空格；不动换行（正文分行有意义）
  return next.replace(/[ \t]{2,}/g, ' ').trim();
}
