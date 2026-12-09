import { describe, expect, it } from 'vitest';
import { MemberDirectory } from './member-directory.ts';
import { MentionError, foldMentionRef, resolveMentionTarget } from './mention-targets.ts';

const A = '7A3B9C1D5E2F4A6B8C0D1E3F5A7B9C2D';
const B = '1F2E3D4C5B6A79880716253443526170';

function fixture(options: { group?: boolean; allowOthers?: boolean; allowEveryone?: boolean; senderId?: string } = {}) {
  const directory = new MemberDirectory();
  directory.record('group', 'g1', [{ openid: A, name: '张三' }, { openid: B, name: '李四' }]);
  return {
    directory,
    options: {
      directory,
      scope: (options.group === false ? 'c2c' : 'group') as 'c2c' | 'group',
      targetId: 'g1',
      ...(options.senderId !== undefined ? { senderId: options.senderId } : {}),
      allowOthers: options.allowOthers ?? true,
      allowEveryone: options.allowEveryone ?? true,
    },
  };
}

describe('resolveMentionTarget — 普通成员', () => {
  it('昵称 → 本群 member_openid', () => {
    const { options } = fixture();
    expect(resolveMentionTarget('张三', options)).toEqual({
      mention: { kind: 'user', openid: A, label: '张三' },
      label: '张三',
    });
  });

  it('短 id 前缀也能解析（历史里名字后面那 8 位）', () => {
    const { options } = fixture();
    expect(resolveMentionTarget(A.slice(0, 8), options).mention).toMatchObject({ kind: 'user', openid: A });
  });

  it('@前缀 / 省略号 / 大小写都能容忍', () => {
    const { options } = fixture();
    expect(resolveMentionTarget('@张三', options).mention).toMatchObject({ openid: A });
    expect(resolveMentionTarget(`${A.slice(0, 8)}…`, options).mention).toMatchObject({ openid: A });
    expect(resolveMentionTarget(A.toLowerCase(), options).mention).toMatchObject({ openid: A });
  });

  it('未知成员：报错带候选名单（模型能照着重写）', () => {
    const { options } = fixture();
    expect(() => resolveMentionTarget('王五', options)).toThrow(MentionError);
    expect(() => resolveMentionTarget('王五', options)).toThrow(/没有「王五」的记录/);
    expect(() => resolveMentionTarget('王五', options)).toThrow(/张三\(7A3B9C1D\)/);
  });

  it('空会话：提示先调 qqbot_members', () => {
    const { options } = fixture();
    options.targetId = 'never-seen';
    expect(() => resolveMentionTarget('张三', options)).toThrow(/qqbot_members/);
  });

  it('重名：报错列出短 id，并教模型用短 id 指定', () => {
    const { directory, options } = fixture();
    directory.record('group', 'g1', [{ openid: 'AABBCCDDEEFF00112233445566778899', name: '张三' }]);
    expect(() => resolveMentionTarget('张三', options)).toThrow(/有多个人叫「张三」/);
    expect(() => resolveMentionTarget('张三', options)).toThrow(/<at:短id>/);
  });

  it('allowOthers=false 时只认发送者', () => {
    const { options } = fixture({ allowOthers: false, senderId: A });
    expect(() => resolveMentionTarget('李四', options)).toThrow(/mention\.allowOthers=false/);
    expect(resolveMentionTarget('sender', options).mention).toMatchObject({ openid: A });
  });
});

describe('resolveMentionTarget — 发送者与全体', () => {
  it('<at:sender> 用本轮发送者的 openid，并从目录取名字', () => {
    const { options } = fixture({ senderId: A });
    expect(resolveMentionTarget('sender', options)).toEqual({
      mention: { kind: 'user', openid: A, label: '张三' },
      label: '张三',
    });
    // 同义写法
    expect(resolveMentionTarget('me', options).mention).toMatchObject({ openid: A });
    expect(resolveMentionTarget('发送者', options).mention).toMatchObject({ openid: A });
  });

  it('目录里没有发送者时用「发送者」当标签，仍然能 @', () => {
    const { options } = fixture({ senderId: B });
    options.directory.forget('group', 'g1');
    expect(resolveMentionTarget('sender', options).label).toBe('发送者');
  });

  it('显式发到别的会话时没有发送者，<at:sender> 报错', () => {
    const { options } = fixture();
    expect(() => resolveMentionTarget('sender', options)).toThrow(/只对当前会话有效/);
  });

  it('<at:all> 受配置与场景限制', () => {
    const { options } = fixture({ allowEveryone: true });
    expect(resolveMentionTarget('all', options)).toEqual({ mention: { kind: 'all' }, label: '@全体成员' });
    expect(resolveMentionTarget('全体成员', options).mention).toMatchObject({ kind: 'all' });

    const denied = fixture({ allowEveryone: false });
    expect(() => resolveMentionTarget('all', denied.options)).toThrow(/mention\.allowEveryone=false/);

    const direct = fixture({ group: false, allowEveryone: true });
    expect(() => resolveMentionTarget('all', direct.options)).toThrow(/私聊里没有/);
  });

  it('空引用单独报错', () => {
    const { options } = fixture();
    expect(() => resolveMentionTarget('   ', options)).toThrow(/没有名字/);
  });
});

describe('foldMentionRef', () => {
  it('折叠 @ 前缀、省略号、空白与大小写', () => {
    expect(foldMentionRef('  @张三…  ')).toBe('张三');
    expect(foldMentionRef('Sender')).toBe('sender');
    expect(foldMentionRef('ABC123...')).toBe('abc123');
  });
});

