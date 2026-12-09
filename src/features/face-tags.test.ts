import { describe, expect, it, vi } from 'vitest';
import { faceNameFromExt, formatFaceLabel, resolveFaceTags } from './face-tags.ts';

/** 造一个新格式表情标签：body 会按 QQ 的方式 base64，验证解码链路 */
function faceTag(payload: unknown): string {
  const ext = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  return `<faceType=1,faceId="3",ext="${ext}">`;
}

describe('faceNameFromExt', () => {
  it('解出 text 字段', () => {
    // 真实样例（群聊 faceId=3）→ {"text":"发呆"}
    expect(faceNameFromExt('eyJ0ZXh0Ijoi5Y+R5ZGGIn0=')).toBe('发呆');
  });

  it('兼容其它名字字段', () => {
    const ext = Buffer.from(JSON.stringify({ faceName: '呲牙' }), 'utf8').toString('base64');
    expect(faceNameFromExt(ext)).toBe('呲牙');
  });

  it('去掉名字外层的方括号', () => {
    const ext = Buffer.from(JSON.stringify({ text: '[满头问号]' }), 'utf8').toString('base64');
    expect(faceNameFromExt(ext)).toBe('满头问号');
  });

  it('text 为空 → undefined（不能退化成「未知表情」）', () => {
    expect(faceNameFromExt(Buffer.from('{"text":""}', 'utf8').toString('base64'))).toBeUndefined();
    expect(faceNameFromExt(Buffer.from('{}', 'utf8').toString('base64'))).toBeUndefined();
  });

  it('非 base64 / 非 JSON / 空值 → undefined', () => {
    expect(faceNameFromExt(undefined)).toBeUndefined();
    expect(faceNameFromExt('')).toBeUndefined();
    expect(faceNameFromExt('not-base64!!')).toBeUndefined();
    expect(faceNameFromExt(Buffer.from('hello', 'utf8').toString('base64'))).toBeUndefined();
  });

  it('URL-safe base64 与缺 padding 也能解', () => {
    const ext = Buffer.from(JSON.stringify({ text: '汤汤呢' }), 'utf8').toString('base64');
    const unpadded = ext.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    expect(faceNameFromExt(unpadded)).toBe('汤汤呢');
  });
});

describe('resolveFaceTags', () => {
  it('把表情标签换成可读标记', () => {
    expect(resolveFaceTags(`哈哈${faceTag({ text: '发疯' })}`)).toBe(`哈哈${formatFaceLabel('发疯')}`);
  });

  it('名字缺失的表情整段丢掉，不写占位符', () => {
    const unresolved = vi.fn();
    expect(resolveFaceTags(`前的${faceTag({ text: '' })}后的`, unresolved)).toBe('前的后的');
    expect(unresolved).toHaveBeenCalledTimes(1);
  });

  it('旧格式只有 id → 丢掉', () => {
    const unresolved = vi.fn();
    expect(resolveFaceTags('看图[<face,id=12/>]', unresolved)).toBe('看图');
    expect(unresolved).toHaveBeenCalledTimes(1);
  });

  it('一条消息多个表情各自解析', () => {
    const content = `${faceTag({ text: '微笑' })}和${faceTag({ text: '发疯' })}`;
    expect(resolveFaceTags(content)).toBe(`${formatFaceLabel('微笑')}和${formatFaceLabel('发疯')}`);
  });

  it('没有表情标签时原样返回', () => {
    expect(resolveFaceTags('普通文本')).toBe('普通文本');
    expect(resolveFaceTags('')).toBe('');
  });

  it('表情被移除后不留连续空格（换行保留）', () => {
    expect(resolveFaceTags(`a ${faceTag({ text: '' })} b`)).toBe('a b');
    expect(resolveFaceTags(`第一行\n${faceTag({ text: '微笑' })}\n第二行`)).toBe(`第一行\n${formatFaceLabel('微笑')}\n第二行`);
  });

  it('容忍属性顺序与额外属性', () => {
    const ext = Buffer.from(JSON.stringify({ text: '微笑' }), 'utf8').toString('base64');
    expect(resolveFaceTags(`<faceId="1",faceType=1,ext="${ext}",foo="bar">`)).toBe(formatFaceLabel('微笑'));
  });
});
