import { describe, expect, it } from 'vitest';
import {
  MENTION_ALL_LABEL,
  extractMentionRefs,
  isMentionableId,
  normalizeInboundMentions,
  normalizeOutboundText,
  parseInboundMentions,
  renderMention,
  renderMentions,
  selfMentionIds,
  stripMentionTags,
} from './mentions.ts';

/** 32 位成员 openid（真实形状：大写十六进制） */
const A = '7A3B9C1D5E2F4A6B8C0D1E3F5A7B9C2D';
const B = '1F2E3D4C5B6A79880716253443526170';

describe('renderMention', () => {
  it('用户渲染成官方文本链标记', () => {
    expect(renderMention({ kind: 'user', openid: A, label: '张三' }))
      .toBe(`<qqbot-at-user id="${A}" />`);
  });

  it('@全体成员 用专用标记', () => {
    expect(renderMention({ kind: 'all' })).toBe('<qqbot-at-everyone />');
  });

  it('openid 非法时抛错，不静默降级', () => {
    // 引号会把属性提前闭合 → 必须拦住，否则正文被注入
    expect(() => renderMention({ kind: 'user', openid: 'a"b', label: 'x' })).toThrow(/openid 非法/);
    expect(() => renderMention({ kind: 'user', openid: 'a b', label: 'x' })).toThrow(/openid 非法/);
    expect(() => renderMention({ kind: 'user', openid: '', label: 'x' })).toThrow(/openid 非法/);
    expect(() => renderMention({ kind: 'user', openid: '<x>', label: 'x' })).toThrow(/openid 非法/);
  });

  it('isMentionableId 接受 URL 安全字符', () => {
    expect(isMentionableId(A)).toBe(true);
    expect(isMentionableId('abc-DEF_123')).toBe(true);
    expect(isMentionableId('张三')).toBe(false);
  });
});

describe('extractMentionRefs', () => {
  it('按出现顺序取出去重后的引用', () => {
    expect(extractMentionRefs('<at:sender> 你好 <at:张三> 和 <at:sender>'))
      .toEqual(['sender', '张三']);
  });

  it('大小写与空白归一后去重', () => {
    expect(extractMentionRefs('<AT:Sender><at: sender ><at:All>')).toEqual(['Sender', 'All']);
  });

  it('空占位符、超长占位符与普通尖括号不误判', () => {
    expect(extractMentionRefs('<at:> <at:   > <at:张三')).toEqual([]);
    expect(extractMentionRefs('<b>加粗</b> @张三')).toEqual([]);
  });
});

describe('renderMentions', () => {
  it('就地渲染，保留正文其余部分', () => {
    const text = '<at:sender> 收到，<at:张三> 你看下';
    const resolved = { sender: { kind: 'user' as const, openid: A, label: '我' } };
    expect(renderMentions(text, (ref) => (ref === '张三'
      ? { kind: 'user', openid: B, label: '张三' }
      : resolved.sender)))
      .toBe(`<qqbot-at-user id="${A}" /> 收到，<qqbot-at-user id="${B}" /> 你看下`);
  });

  it('@全体走专用标记', () => {
    expect(renderMentions('<at:all> 开会了', () => ({ kind: 'all' })))
      .toBe('<qqbot-at-everyone /> 开会了');
  });

  it('占位符大小写不敏感（模型偶尔写 <AT:...>）', () => {
    expect(renderMentions('<AT:sender> 你好', () => ({ kind: 'user', openid: A, label: '我' })))
      .toBe(`<qqbot-at-user id="${A}" /> 你好`);
  });

  it('没有占位符时原样返回', () => {
    expect(renderMentions('普通文本', () => { throw new Error('不该被调用'); })).toBe('普通文本');
  });

  it('解析失败时把错误抛给调用方（由工具翻译成纠错提示）', () => {
    expect(() => renderMentions('<at:不存在的人>', () => { throw new Error('未知成员'); }))
      .toThrow('未知成员');
  });
});

describe('normalizeOutboundText', () => {
  it('拒收旧协议标记并报告', () => {
    const result = normalizeOutboundText(`<@${A}> 你好 <@!${B}>`);
    expect(result.rejected).toEqual([`<@${A}>`, `<@!${B}>`]);
    expect(result.text.trim()).toBe('你好');
  });

  it('拒收模型手写的平台标记（id 大概率是错的）', () => {
    const result = normalizeOutboundText(`<qqbot-at-user id="${A}" /> 你好`);
    expect(result.rejected).toEqual([`<qqbot-at-user id="${A}" />`]);
    expect(result.text.trim()).toBe('你好');
  });

  it('没有标记时原样返回，且不碰占位符', () => {
    const text = '<at:sender> 你好';
    const result = normalizeOutboundText(text);
    expect(result.rejected).toEqual([]);
    expect(result.text).toBe(text);
  });
});

describe('stripMentionTags', () => {
  it('剥掉平台标记 / 旧协议 / 未解析占位符', () => {
    const text = `<qqbot-at-user id="${A}" /> 你好 <@${B}> 在吗 <at:张三> 你看`;
    expect(stripMentionTags(text)).toBe('你好 在吗 你看');
  });

  it('只在含标记的行上收敛空白，其余行一字不动', () => {
    const text = `    const a = 1;\n<qqbot-at-user id="${A}" />你好\n\n      return a;`;
    expect(stripMentionTags(text)).toBe(`    const a = 1;\n你好\n\n      return a;`);
  });

  it('没有标记时原样返回（含连续空格）', () => {
    expect(stripMentionTags('a  b   c')).toBe('a  b   c');
  });

  it('@全体标记也剥掉', () => {
    expect(stripMentionTags('<qqbot-at-everyone /> 开会')).toBe('开会');
  });
});

describe('normalizeInboundMentions', () => {
  it('归一化平台 mentions[]：群聊取 member_openid 与群内昵称', () => {
    expect(normalizeInboundMentions([{
      scope: 'single',
      member_openid: A,
      id: 'ignored',
      member_nickname: '张三',
      username: '张三三',
      member_role: 'admin',
    }])).toEqual([{ openid: A, name: '张三', role: 'admin' }]);
  });

  it('私聊回落到 user_openid / id', () => {
    expect(normalizeInboundMentions([{ user_openid: B }])).toEqual([{ openid: B }]);
    expect(normalizeInboundMentions([{ id: B }])).toEqual([{ openid: B }]);
  });

  it('@全体成员 与 @机器人自己 分开处理', () => {
    expect(normalizeInboundMentions([{ scope: 'all' }])).toEqual([{ all: true }]);
    expect(normalizeInboundMentions([{ member_openid: A, is_you: true }])).toEqual([]);
  });

  it('坏数据整条丢弃', () => {
    expect(normalizeInboundMentions([null, 'x', 3, { nickname: '没有 id' }])).toEqual([]);
    expect(normalizeInboundMentions(undefined)).toEqual([]);
    expect(normalizeInboundMentions('nope')).toEqual([]);
  });

  it('机器人条目标记 isBot', () => {
    expect(normalizeInboundMentions([{ member_openid: A, bot: true }]))
      .toEqual([{ openid: A, isBot: true }]);
  });
});

describe('parseInboundMentions', () => {
  it('把 <@openid> 换成 @昵称，并回传被 @ 的人', () => {
    const result = parseInboundMentions(`<@${A}> 你看下`, [{ openid: A, name: '张三' }]);
    expect(result.text).toBe('@张三 你看下');
    expect(result.ats).toEqual([{ openid: A, name: '张三' }]);
  });

  it('未知 id 用短标识兜底（不是整段裸 openid）', () => {
    const result = parseInboundMentions(`<@${A}> hi`, []);
    expect(result.text).toBe('@7A3B9C1D… hi');
    // 目录仍能据此登记「本群有这个人」，等他自己说话再补名字
    expect(result.ats).toEqual([{ openid: A }]);
  });

  it('@全体成员 与重复 @ 都不重复登记', () => {
    const result = parseInboundMentions(`<@all> <@${A}> <@${A}>`, [{ openid: A, name: '张三' }]);
    expect(result.text).toBe('@全体成员 @张三 @张三');
    expect(result.ats).toEqual([{ all: true }, { openid: A, name: '张三' }]);
  });

  it('没有标记时原样返回，不动正文', () => {
    const content = '普通文本 带 两个 空格';
    expect(parseInboundMentions(content)).toEqual({ text: content, ats: [] });
  });

  it('顺手兼容被转发/回显回来的平台标记', () => {
    const result = parseInboundMentions(`<qqbot-at-user id="${A}" /> 你好`, [{ openid: A, name: '张三' }]);
    expect(result.text).toBe('@张三 你好');
  });

  it('keepIds 指定的 id 原样保留（机器人自己，留给 @ 门控与清洗器）', () => {
    const result = parseInboundMentions(
      `<@!${A}> 你好 <@${B}>`,
      [{ openid: B, name: '李四' }],
      { keepIds: [A] },
    );
    expect(result.text).toBe(`<@!${A}> 你好 @李四`);
    // 保留的标记不进 ats（它不是「被 @ 的人」，是机器人自己）
    expect(result.ats).toEqual([{ openid: B, name: '李四' }]);
  });
});

describe('selfMentionIds', () => {
  it('只取 is_you 条目的 id，三种字段都收且去重', () => {
    expect(selfMentionIds([
      { member_openid: A, is_you: true },
      { user_openid: B, is_you: true },
      { member_openid: A, is_you: true },
      { member_openid: B },
    ])).toEqual([A, B]);
  });

  it('坏数据返回空数组', () => {
    expect(selfMentionIds(undefined)).toEqual([]);
    expect(selfMentionIds('x')).toEqual([]);
    expect(selfMentionIds([null, { is_you: true }])).toEqual([]);
  });
});

describe('MENTION_ALL_LABEL', () => {
  it('是给人看的写法', () => {
    expect(MENTION_ALL_LABEL).toBe('@全体成员');
  });
});
