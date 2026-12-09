import { describe, expect, it } from 'vitest';
import { MemberDirectory, formatCandidate, getMemberDirectory, memberLabel } from './member-directory.ts';

const A = '7A3B9C1D5E2F4A6B8C0D1E3F5A7B9C2D';
const B = '1F2E3D4C5B6A79880716253443526170';
const C = 'AABBCCDDEEFF00112233445566778899';

/** 造一个可控时钟，验证 lastSeen 刷新与淘汰顺序 */
function createDirectory(options: { membersPerScope?: number; maxScopes?: number } = {}) {
  let clock = 1000;
  return new MemberDirectory({
    ...options,
    now: () => {
      clock += 1;
      return clock;
    },
  });
}

describe('MemberDirectory.record / resolve', () => {
  it('按昵称解析到本群成员', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);

    expect(directory.resolve('group', 'g1', '张三')).toEqual({
      ok: true,
      member: expect.objectContaining({ openid: A, name: '张三' }),
    });
  });

  it('完整 openid、短标识、带省略号的短标识都能解析（大小写不敏感）', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);

    expect(directory.resolve('group', 'g1', A.toLowerCase())).toMatchObject({ ok: true });
    expect(directory.resolve('group', 'g1', A.slice(0, 8))).toMatchObject({ ok: true });
    // 历史里是 `[张三 (7A3B9C1D…)]`，模型可能连省略号一起抄
    expect(directory.resolve('group', 'g1', `${A.slice(0, 8)}…`)).toMatchObject({ ok: true });
  });

  it('引用可以是 @前缀 或占位符原文', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);

    expect(directory.resolve('group', 'g1', '@张三')).toMatchObject({ ok: true });
    expect(directory.resolve('group', 'g1', '<at:张三>')).toMatchObject({ ok: true });
  });

  it('同名不同群绝不串', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);
    directory.record('group', 'g2', [{ openid: B, name: '张三' }]);

    expect(directory.resolve('group', 'g1', '张三')).toMatchObject({ ok: true, member: { openid: A } });
    expect(directory.resolve('group', 'g2', '张三')).toMatchObject({ ok: true, member: { openid: B } });
    // 群里的人到别的群不成立（member_openid 只在本群有效）
    expect(directory.resolve('group', 'g3', '张三')).toMatchObject({ ok: false, reason: 'unknown' });
    expect(directory.resolve('c2c', 'g1', '张三')).toMatchObject({ ok: false, reason: 'unknown' });
  });

  it('同一群内重名 → ambiguous，候选带短标识供模型区分', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [
      { openid: A, name: '张三' },
      { openid: B, name: '张三' },
    ]);

    const result = directory.resolve('group', 'g1', '张三');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.reason).toBe('ambiguous');
    expect(result.candidates).toEqual([
      formatCandidate({ openid: A, name: '张三', lastSeen: 0 }),
      formatCandidate({ openid: B, name: '张三', lastSeen: 0 }),
    ]);
    expect(result.candidates[0]).toContain(A.slice(0, 8));
  });

  it('未知成员 → unknown，并给出候选名单（不是空手报错）', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: A, name: '张三' }, { openid: B }]);

    const result = directory.resolve('group', 'g1', '李四');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.reason).toBe('unknown');
    expect(result.candidates).toHaveLength(2);
    // 没名字的成员用短 id 当候选
    expect(result.candidates).toContain(B.slice(0, 8));
  });

  it('空引用单独分类（模型写了空占位符）', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);
    expect(directory.resolve('group', 'g1', '   ')).toEqual({ ok: false, reason: 'empty', candidates: [] });
    expect(directory.resolve('group', 'g1', '@')).toEqual({ ok: false, reason: 'empty', candidates: [] });
  });

  it('没登记过的会话：unknown 而不是抛错（重启后的正常状态）', () => {
    const directory = createDirectory();
    expect(directory.resolve('group', 'never-seen', '张三')).toEqual({ ok: false, reason: 'unknown', candidates: [] });
    expect(directory.list('group', 'never-seen')).toEqual([]);
    expect(directory.size('group', 'never-seen')).toBe(0);
  });
});

describe('MemberDirectory 记录细节', () => {
  it('后到的无名消息不会抹掉已知昵称，lastSeen 会刷新', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);
    const first = directory.list('group', 'g1')[0];
    directory.record('group', 'g1', [{ openid: A }]);
    const second = directory.list('group', 'g1')[0];

    expect(second?.name).toBe('张三');
    expect(second?.lastSeen).toBeGreaterThan(first?.lastSeen ?? 0);
  });

  it('机器人条目带 isBot，角色保留', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: A, name: '群管', role: 'admin', isBot: true }]);

    const [member] = directory.list('group', 'g1');
    expect(member).toMatchObject({ role: 'admin', isBot: true });
  });

  it('坏 openid 整条跳过，不白占会话名额', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: '  ' }, { openid: A, name: '张三' }]);

    expect(directory.size('group', 'g1')).toBe(1);
    directory.record('group', 'g2', [{ openid: '   ' }]);
    expect(directory.size('group', 'g2')).toBe(0);
  });

  it('list 按最近出现排序并限制条数', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);
    directory.record('group', 'g1', [{ openid: B, name: '李四' }]);

    expect(directory.list('group', 'g1').map(memberLabel)).toEqual(['李四', '张三']);
    expect(directory.list('group', 'g1', 1).map(memberLabel)).toEqual(['李四']);
  });
});

describe('MemberDirectory 有界性', () => {
  it('单会话成员超限时丢最久没出现的', () => {
    const directory = createDirectory({ membersPerScope: 2 });
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);
    directory.record('group', 'g1', [{ openid: B, name: '李四' }]);
    directory.record('group', 'g1', [{ openid: C, name: '王五' }]);

    expect(directory.size('group', 'g1')).toBe(2);
    expect(directory.resolve('group', 'g1', '张三')).toMatchObject({ ok: false });
    expect(directory.resolve('group', 'g1', '王五')).toMatchObject({ ok: true });
  });

  it('会话数超限时丢最久没活动的整组，被重新登记过的组能留下', () => {
    const directory = createDirectory({ maxScopes: 2 });
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);
    directory.record('group', 'g2', [{ openid: B, name: '李四' }]);
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]); // 刷新 g1
    directory.record('group', 'g3', [{ openid: C, name: '王五' }]);

    expect(directory.size('group', 'g1')).toBe(1);
    expect(directory.size('group', 'g2')).toBe(0);
    expect(directory.size('group', 'g3')).toBe(1);
  });

  it('forget / clear 之后解析回到 unknown', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);
    directory.forget('group', 'g1');
    expect(directory.resolve('group', 'g1', '张三')).toMatchObject({ ok: false, reason: 'unknown' });

    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);
    directory.clear();
    expect(directory.size('group', 'g1')).toBe(0);
  });
});

describe('getMemberDirectory', () => {
describe('get（按 openid 取单个成员）', () => {
  it('命中时返回副本，大小写不敏感', () => {
    const directory = createDirectory();
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);

    expect(directory.get('group', 'g1', A)).toMatchObject({ openid: A, name: '张三' });
    expect(directory.get('group', 'g1', A.toLowerCase())).toMatchObject({ openid: A });
    // 返回副本：外部改动不能污染目录
    const member = directory.get('group', 'g1', A);
    if (member !== undefined) member.name = '篡改';
    expect(directory.get('group', 'g1', A)?.name).toBe('张三');
  });

  it('没登记过的会话 / 空 openid 返回 undefined', () => {
    const directory = createDirectory();
    expect(directory.get('group', 'g1', A)).toBeUndefined();
    directory.record('group', 'g1', [{ openid: A, name: '张三' }]);
    expect(directory.get('group', 'g2', A)).toBeUndefined();
    expect(directory.get('group', 'g1', '   ')).toBeUndefined();
  });
});

  it('是同一个共享实例（登记与解析必须落在同一份目录上）', () => {
    expect(getMemberDirectory()).toBe(getMemberDirectory());
  });
});
