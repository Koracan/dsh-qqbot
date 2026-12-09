import { DESCRIBE_IMAGE_TOOL_NAME } from "../media/vision-tool.js";
const DESCRIPTION = 'Inspect one image and return the text the user needs. The image is a local absolute path '
    + '(downloaded by the QQ bot) or an http(s) URL. Use this when the user references an image, '
    + 'or when a task needs OCR, chart/diagram reading, screenshot or UI analysis, translation of '
    + 'image text, or photo understanding. Always pass an explicit `prompt` with a precise '
    + 'instruction (e.g. "transcribe all text", "extract the table as CSV", "translate the text '
    + 'into Chinese") instead of relying on the generic default.';
/** 构造 qqbot_describe_image 的工具定义（视觉未启用时返回 undefined） */
export function createDescribeImageTool(service) {
    const vision = service.config.vision;
    if (!vision.enabled)
        return undefined;
    if (!vision.provider || !vision.model)
        return undefined;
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
            render: (_args, value) => [
                { type: 'text', text: value.text },
            ],
        },
        async execute(args, exec) {
            const { image, prompt } = args;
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
//# sourceMappingURL=describe-image-tool.js.map