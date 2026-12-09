/**
 * qqbot_members 工具 — 列出当前会话里可以 @ 的人
 *
 * 成员目录是入站消息的副产品（见 features/member-directory.ts）：只有说过话或被 @ 过
 * 的人才会出现 —— 平台没有「按昵称查群成员」的接口，这是唯一能拿到 member_openid 的
 * 途径。模型在写 `<at:名字>` 之前不确定时先查一次，比猜错再报错省一轮。
 *
 * 只回短标识（openid 前 8 位），不回完整 openid：模型不需要它，抄错还会静默失败。
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { QQBotService } from '../service/qqbot-service.ts';

/** 工具名（qqbot 前缀避免与其他通道的同名工具冲突） */
export const MEMBERS_TOOL_NAME = 'qqbot_members';

const DESCRIPTION =
  'List the people you can @-mention in the current QQ conversation. Only members who have '
  + 'spoken in this chat (or were mentioned in it) are known, so the list can be incomplete for a '
  + 'group. Each entry carries a nickname and an 8-character short id; use either one in '
  + '<at:NAME> / <at:SHORTID> when calling qqbot_send_message.';

/** 构造 qqbot_members 的工具定义 */
export function createMembersTool(service: QQBotService): Record<string, unknown> {
  return {
    name: MEMBERS_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          target: { type: 'string' },
          count: { type: 'integer' },
          members: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                role: { type: 'string' },
                isBot: { type: 'boolean' },
              },
              required: ['id'],
              additionalProperties: false,
            },
          },
        },
        required: ['target', 'count', 'members'],
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => {
        const v = value as { target: string; count: number; members: Array<{ id: string; name?: string }> };
        if (v.count === 0) {
          return [{ type: 'text', text: '这个会话里还没有可以 @ 的人（只有说过话或被 @ 过的人会被记住）' }];
        }
        const list = v.members.map((member) => (member.name === undefined ? member.id : `${member.name}(${member.id})`)).join('、');
        return [{ type: 'text', text: `本会话可 @ 的 ${v.count} 人：${list} → ${v.target}` }];
      },
    },
    async execute(_args: unknown, exec: { signal: AbortSignal; agent?: unknown }): Promise<Record<string, unknown>> {
      const result = service.mentionables(exec.agent);
      if (result === undefined) {
        throw new Error('qqbot_members: 无法确定当前 QQ 会话（这个工具只能在 QQ 会话里用）');
      }
      return {
        target: `${result.scope}:${result.targetId}`,
        count: result.members.length,
        members: result.members,
      };
    },
  };
}

