import { describe, expect, it } from 'vitest';
import type { MentionConfig } from '../config.ts';
import { mentionPrompt } from './mention.ts';

function config(overrides: Partial<MentionConfig> = {}): MentionConfig {
  return { enabled: true, allowOthers: true, allowEveryone: false, ...overrides };
}

describe('mentionPrompt', () => {
  it('群聊注入：写法、能力边界、纠错路径都说清', () => {
    const text = mentionPrompt('group', config());
    expect(text).toContain('<at:sender>');
    expect(text).toContain('<at:昵称>');
    expect(text).toContain('qqbot_members');
    expect(text).toContain('qqbot_send_message');
    // 原始标记必须被明确劝退（群里不会解析成 @，id 也跨群无效）
    expect(text).toContain('<qqbot-at-user');
  });

  it('私聊不注入（没有别人可 @）', () => {
    expect(mentionPrompt('c2c', config())).toBe('');
  });

  it('关掉后整段不注入（提示词不宣传已关掉的能力）', () => {
    expect(mentionPrompt('group', config({ enabled: false }))).toBe('');
  });

  it('只允许 @ 发送者时不提昵称写法', () => {
    const text = mentionPrompt('group', config({ allowOthers: false }));
    expect(text).toContain('只允许 @ 本轮发送者');
    expect(text).not.toContain('<at:昵称>');
  });

  it('@全体成员 只在开启时出现，并说明管理员/每天一次的限制', () => {
    expect(mentionPrompt('group', config())).not.toContain('<at:all>');
    const text = mentionPrompt('group', config({ allowEveryone: true }));
    expect(text).toContain('<at:all>');
    expect(text).toContain('管理员');
    expect(text).toContain('每天');
  });
});

