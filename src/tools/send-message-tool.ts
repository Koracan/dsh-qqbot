/**
 * qqbot_send_message 工具 — 把一段或多段文本发到当前 QQ 会话（要求 1：解耦发消息）
 *
 * 语义：**agent 的收尾 message 不会被自动发到 QQ**。模型要在聊天里说点什么，
 * 必须显式调用本工具。这让「模型思考/输出」与「机器人对外发言」彻底分开：
 * 一次回复可以由多次发送组成，也可以完全不发。
 *
 * `text` 支持数组：一次调用按顺序发出多条消息，省掉「每条消息一轮工具调用」的开销。
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { resolveToolTarget, type QQBotService } from '../service/qqbot-service.ts';

/** 工具名（qqbot 前缀避免与其他通道的同名工具冲突） */
export const SEND_MESSAGE_TOOL_NAME = 'qqbot_send_message';

const DESCRIPTION =
  'Deliver text messages to the QQ chat of the current conversation (the user or group you are '
  + 'talking to). Your final answer is not delivered to the chat on its own, so call this tool '
  + 'whenever the user should see a reply. Put every message of one reply in the `text` array so a '
  + 'single call sends them all. '
  + 'Set `target` only when the messages belong to a different chat than the current one.';

/** qqbot_send_message 的合法参数（单个字符串等价于只含一条消息的数组） */
interface SendMessageArgs {
  text: string | string[];
  target?: string;
}

/** 构造 qqbot_send_message 的工具定义 */
export function createSendMessageTool(service: QQBotService): Record<string, unknown> {
  return {
    name: SEND_MESSAGE_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'array',
          items: { type: 'string' },
          description: 'Messages to deliver, in order. One entry per QQ message. Markdown is supported.',
        },
        target: {
          type: 'string',
          description: 'Optional send target as "c2c:openid" or "group:openid". Omit to send to the current conversation.',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          target: { type: 'string' },
          count: { type: 'integer' },
          length: { type: 'integer' },
        },
        required: ['target', 'count', 'length'],
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => {
        const v = value as { target: string; count: number; length: number };
        return [{ type: 'text', text: `已发送 ${v.count} 条消息（共 ${v.length} 字） → ${v.target}` }];
      },
    },
    async execute(args: unknown, exec: { signal: AbortSignal; agent?: unknown }): Promise<Record<string, unknown>> {
      const { text, target } = args as SendMessageArgs;
      // 只接受数组。模型常把多条消息折叠成一条字符串（甚至 JSON.stringify 成
      // '["a","b"]'），那样整段回复会被揉成一坨或连方括号一起发出去，
      // 所以这里显式拒绝并给出可纠正的报错。
      if (typeof text === 'string') {
        const trimmed = text.trim();
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
          throw new Error(
            'qqbot_send_message: `text` was given a JSON-encoded string — pass the array itself, '
            + 'not JSON.stringify(...) of it; a JSON-encoded string is rejected',
          );
        }
        throw new Error('qqbot_send_message: `text` must be a non-empty array of strings (got a bare string)');
      }
      if (!Array.isArray(text) || text.length === 0) {
        throw new Error('qqbot_send_message: `text` must be a non-empty array of strings');
      }
      const messages = text;
      for (const [index, message] of messages.entries()) {
        if (typeof message !== 'string' || message.trim().length === 0) {
          throw new Error(`qqbot_send_message: \`text[${index}]\` must be a non-empty string`);
        }
      }

      const replyTarget = resolveToolTarget(service, exec.agent, target);
      let length = 0;
      for (const [index, message] of messages.entries()) {
        try {
          await service.sendMessage(replyTarget, message);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const progress = index === 0 ? 'none delivered' : `${index}/${messages.length} delivered`;
          throw new Error(
            `qqbot_send_message: message ${index + 1}/${messages.length} failed`
            + ` (${progress}): ${detail}`,
          );
        }
        length += message.length;
      }

      return {
        target: `${replyTarget.scope}:${replyTarget.targetId}`,
        count: messages.length,
        length,
      };
    },
  };
}
