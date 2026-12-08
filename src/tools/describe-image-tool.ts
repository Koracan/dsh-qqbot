/**
 * qqbot_describe_image 工具 — 读图并返回模型给出的文字
 *
 * 复用宿主 llm + attachments 服务（句柄由 qqbot 服务透出，preset 不重复配置）。
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { QQBotService } from '../service/qqbot-service.ts';
import { DESCRIBE_IMAGE_TOOL_NAME } from '../media/vision-tool.ts';

const DESCRIPTION =
  'Inspect one image and return the text the user needs. The image is a local absolute path '
  + '(downloaded by the QQ bot) or an http(s) URL. Use this when the user references an image, '
  + 'or when a task needs OCR, chart/diagram reading, screenshot or UI analysis, translation of '
  + 'image text, or photo understanding. Always pass an explicit `prompt` with a precise '
  + 'instruction (e.g. "transcribe all text", "extract the table as CSV", "translate the text '
  + 'into Chinese") instead of relying on the generic default.';

/** qqbot_describe_image 的合法参数 */
interface DescribeImageArgs {
  image: string;
  prompt?: string;
}

/** 构造 qqbot_describe_image 的工具定义（视觉未启用时返回 undefined） */
export function createDescribeImageTool(service: QQBotService): Record<string, unknown> | undefined {
  const vision = service.config.vision;
  if (!vision.enabled) return undefined;
  if (!vision.provider || !vision.model) return undefined;

  return {
    name: DESCRIBE_IMAGE_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        image: {
          type: 'string',
          description: 'Absolute path to a local image file, or an http(s) URL of the image.',
        },
        prompt: {
          type: 'string',
          description: 'Your precise instruction for the vision model about this image.',
        },
      },
      required: ['image'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          model: { type: 'string' },
          image: { type: 'string' },
          mimeType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] },
          bytes: { type: 'integer' },
        },
        required: ['text', 'model', 'image', 'mimeType', 'bytes'],
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => [
        { type: 'text', text: (value as { text: string }).text },
      ],
    },
    async execute(args: unknown, exec: { signal: AbortSignal }): Promise<Record<string, unknown>> {
      const { image, prompt } = args as DescribeImageArgs;
      if (typeof image !== 'string' || image.length === 0) {
        throw new Error('qqbot_describe_image: `image` must be a non-empty string');
      }
      const result = await service.describeImage(image, prompt, exec.signal);
      return {
        text: result.text,
        model: result.model,
        image: result.image,
        mimeType: result.mimeType,
        bytes: result.bytes,
      };
    },
  };
}
