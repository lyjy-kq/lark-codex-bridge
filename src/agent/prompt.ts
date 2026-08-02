/**
 * 本文件负责构造发送给本地 agent 的对话输入，并隔离桥接器内部元数据。
 *
 * 调用方可以继续传入聊天路由和桥接器指令，以保持现有调用协议兼容；
 * 这些字段只供桥接器内部使用，不会被序列化到 agent 的 user prompt。
 */

/** 描述桥接消息的来源类型。 */
export type BridgePromptSource = 'im' | 'card' | 'comment';

/** 描述消息中被 @ 的账号。 */
export interface BridgePromptMention {
  /** 被 @ 账号的 open_id。 */
  openId?: string;
  /** 被 @ 账号的展示名称。 */
  name?: string;
  /** 被 @ 账号是否为机器人。 */
  isBot?: boolean;
}

/** 描述桥接器收到消息时使用的聊天路由元数据。 */
export interface BridgePromptContext {
  /** 飞书聊天 ID。 */
  chatId: string;
  /** 飞书聊天类型。 */
  chatType: string;
  /** 当前消息发送者 ID。 */
  senderId: string;
  /** 当前消息发送者名称。 */
  senderName?: string;
  /** 发送者是人类用户还是其他机器人。 */
  senderType?: 'user' | 'bot';
  /** 当前桥接机器人的 open_id。 */
  botOpenId?: string;
  /** 触发消息中去重后的被 @ 账号。 */
  mentions?: BridgePromptMention[];
  /** 当前消息所在的话题 ID。 */
  threadId?: string;
  /** 本次批量消息的消息 ID 列表。 */
  messageIds?: string[];
  /** 消息来源类型。 */
  source: BridgePromptSource;
}

/** 描述一条被引用的历史消息。 */
export interface BridgePromptQuotedMessage {
  /** 被引用消息 ID。 */
  messageId: string;
  /** 被引用消息发送者 ID。 */
  senderId: string;
  /** 被引用消息发送者名称。 */
  senderName?: string;
  /** 被引用消息创建时间。 */
  createdAt?: string;
  /** 被引用消息的原始内容类型。 */
  rawContentType: string;
  /** 被引用消息正文。 */
  content: string;
}

/** 描述消息中的交互卡片内容。 */
export interface BridgePromptInteractiveCard {
  /** 承载卡片的消息 ID。 */
  messageId?: string;
  /** 卡片原始内容。 */
  content: unknown;
}

/** 描述首次进入话题时补充的上游消息正文。 */
export interface BridgePromptTopicMessage {
  /** 上游消息 ID。 */
  messageId: string;
  /** 上游消息发送者 ID。 */
  senderId: string;
  /** 上游消息发送者名称。 */
  senderName?: string;
  /** 上游消息发送者类型。 */
  senderType?: 'user' | 'bot';
  /** 上游消息创建时间。 */
  createdAt?: string;
  /** 上游消息的原始内容类型。 */
  rawContentType: string;
  /** 上游消息正文。 */
  content: string;
}

/** 描述云文档评论中与问题有关的正文。 */
export interface BridgePromptComment {
  /** 评论范围的内部标识。 */
  commentScopeId: string;
  /** 评论是否针对整篇文档。 */
  isWholeDocument: boolean;
  /** 相关云文档链接。 */
  docsLink?: string;
  /** 用户在评论中提出的问题。 */
  question: string;
  /** 用户引用的文档正文。 */
  quote?: string;
}

/** 描述随消息传入的本地附件。 */
export interface BridgePromptAttachment {
  /** 本地附件绝对路径。 */
  path: string;
  /** 附件类型。 */
  kind: string;
  /** 附件内容哈希。 */
  hash?: string;
  /** 附件字节数。 */
  size?: number;
  /** 附件 MIME 类型。 */
  mime?: string;
  /** 产生附件的消息 ID。 */
  sourceMessageId?: string;
  /** 附件是否为必需项。 */
  requiredness?: 'required' | 'optional';
  /** 附件处理决策。 */
  decision?: 'accepted' | 'rejected' | 'skipped';
  /** 附件被拒绝或跳过的原因。 */
  rejectionReason?: string;
}

/** 描述构造 agent 对话输入所需的全部数据。 */
export interface BuildAgentPromptInput {
  /** 桥接器内部路由元数据，不会进入最终对话输入。 */
  context: BridgePromptContext;
  /** 桥接器内部行为指令，不会进入最终对话输入。 */
  instructions?: string[];
  /** 当前批量消息的正文。 */
  userInput: string;
  /** 话题中需要补充给 agent 的历史正文。 */
  topicContext?: BridgePromptTopicMessage[];
  /** 用户明确引用的历史消息。 */
  quotedMessages?: BridgePromptQuotedMessage[];
  /** 用户发送或引用的交互卡片。 */
  interactiveCards?: BridgePromptInteractiveCard[];
  /** 云文档评论正文。 */
  comment?: BridgePromptComment;
  /** 当前消息携带的本地附件。 */
  attachments?: BridgePromptAttachment[];
}

/** 描述允许进入对话输入的附件摘要。 */
interface ConversationAttachment {
  /** agent 读取附件时使用的本地路径。 */
  path: string;
  /** 附件类型。 */
  kind: string;
}

/**
 * 构造只包含对话内容的 agent 输入。
 *
 * @param input 桥接器收集的消息、上下文和附件数据。
 * @returns 仅包含 user_input 对话块的安全文本。
 */
export function buildAgentPrompt(input: BuildAgentPromptInput): string {
  const conversationParts = [
    ...(input.topicContext?.map((message) => message.content) ?? []),
    ...(input.quotedMessages?.map((message) => message.content) ?? []),
    ...(input.interactiveCards?.map((card) => safeJsonStringify(card.content)) ?? []),
    ...(input.comment ? [input.comment.quote, input.comment.question] : []),
    input.userInput,
  ];
  const conversationText = conversationParts
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .join('\n\n');
  const attachments = compactConversationAttachments(input.attachments);

  return promptSection('user_input', {
    text: conversationText,
    ...(attachments.length > 0 ? { attachments } : {}),
  });
}

/**
 * 删除附件中的桥接器追踪字段，只保留 agent 访问附件所需的信息。
 *
 * @param attachments 桥接器解析出的附件列表。
 * @returns 仅包含本地路径和附件类型的摘要列表。
 */
function compactConversationAttachments(
  attachments: readonly BridgePromptAttachment[] | undefined,
): ConversationAttachment[] {
  return (attachments ?? [])
    .filter((attachment) => attachment.path.trim().length > 0)
    .map((attachment) => ({ path: attachment.path, kind: attachment.kind }));
}

/**
 * 将任意值编码为不会破坏 prompt 区块的 JSON 文本。
 *
 * @param tag 区块名称。
 * @param value 要编码的值。
 * @returns 带有开始和结束标签的 JSON 区块。
 */
export function promptSection(tag: string, value: unknown): string {
  return `<${tag}>\n${safeJsonStringify(value)}\n</${tag}>`;
}

/**
 * 安全序列化任意 JSON 值，避免用户正文伪造 prompt 区块边界。
 *
 * @param value 要序列化的值。
 * @returns 经过边界字符转义的 JSON 文本。
 */
export function safeJsonStringify(value: unknown): string {
  return (JSON.stringify(value) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
