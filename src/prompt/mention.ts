/**
 * @ 提及提示词 — 告诉模型「能 @ 谁、怎么写、写错了会怎样」
 *
 * 只在群聊注入：私聊没有「别人」可 @（<at:sender> 等价于直接说话），注入只会白占
 * 上下文。mention.enabled=false 时整段不注入 —— 提示词不该宣传一个已经关掉的能力。
 *
 * 写法与能力边界必须和 features/mention-targets.ts 的实际解析一致：模型看到的就是
 * 它真正能用的（名字 / 短 id / sender / all），不列平台原始标记。
 */
import type { MentionConfig } from '../config.ts';
import type { QQScope } from './scope.ts';

export const MENTION_SECTION_NAME = 'qqbot:mention';

/** 紧跟 rules（400）：通道事实 → @ 能力 → 人设/补充词 */
export const MENTION_ORDER = 410;

/** 生成 @ 能力提示词；不该注入时返回空串（空 section 会被宿主丢弃） */
export function mentionPrompt(scope: QQScope, mention: MentionConfig): string {
  if (scope !== 'group' || !mention.enabled) return '';

  const lines = [
    '群里可以 @ 人，但只在你调用 qqbot_send_message 发消息时生效（收尾正文里写不算）。',
    '- @ 本轮给你发消息的人：<at:sender>',
  ];
  if (mention.allowOthers) {
    lines.push(
      '- @ 群里某个人：<at:昵称>，或 <at:短id>（历史消息里名字后面括号中的 8 位就是短 id）',
      '- 只有在这个群说过话、或被别人 @ 过的人才认得出来；不确定能 @ 谁时先调 qqbot_members',
    );
  } else {
    lines.push('- 目前只允许 @ 本轮发送者，@ 其他人会被拒绝');
  }
  if (mention.allowEveryone) {
    lines.push('- @全体成员：<at:all>（需要机器人是群管理员，每个群每天只能用 1 次）');
  }
  lines.push(
    '名字写错时这次发送会失败并列出可选的人，照着改再发一次就行。',
    '不要自己写 <@id> 或 <qqbot-at-user .../> 这类原始标记：群里不会解析成 @，而且 id 跨群无效。',
  );
  return lines.join('\n');
}

