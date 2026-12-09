/** 工具名（qqbot 前缀避免与其他通道的同名工具冲突） */
export const MEMBERS_TOOL_NAME = 'qqbot_members';
const DESCRIPTION = 'List the people you can @-mention in the current QQ conversation. Only members who have '
    + 'spoken in this chat (or were mentioned in it) are known, so the list can be incomplete for a '
    + 'group. Each entry carries a nickname and an 8-character short id; use either one in '
    + '<at:NAME> / <at:SHORTID> when calling qqbot_send_message.';
/** 构造 qqbot_members 的工具定义 */
export function createMembersTool(service) {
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
            render: (_args, value) => {
                const v = value;
                if (v.count === 0) {
                    return [{ type: 'text', text: '这个会话里还没有可以 @ 的人（只有说过话或被 @ 过的人会被记住）' }];
                }
                const list = v.members.map((member) => (member.name === undefined ? member.id : `${member.name}(${member.id})`)).join('、');
                return [{ type: 'text', text: `本会话可 @ 的 ${v.count} 人：${list} → ${v.target}` }];
            },
        },
        async execute(_args, exec) {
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
//# sourceMappingURL=members-tool.js.map