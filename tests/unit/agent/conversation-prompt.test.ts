/**
 * 本文件验证发送给 agent 的回合输入只保留与对话有关的内容。
 */

import { describe, expect, it } from 'vitest';
import { buildAgentPrompt } from '../../../src/agent/prompt';

describe('conversation prompt boundary', () => {
  it('omits bridge metadata and instructions while retaining conversation content', () => {
    const prompt = buildAgentPrompt({
      context: {
        chatId: 'oc_secret_chat',
        chatType: 'group',
        senderId: 'ou_secret_sender',
        senderName: '张三',
        threadId: 'omt_secret_thread',
        messageIds: ['om_secret_current'],
        source: 'im',
      },
      instructions: ['这条桥接器内部指令不应进入对话输入'],
      userInput: '请帮我检查这个错误',
      topicContext: [
        {
          messageId: 'om_secret_topic',
          senderId: 'ou_secret_topic_sender',
          senderName: '李四',
          senderType: 'user',
          createdAt: '2026-07-31T00:00:00.000Z',
          rawContentType: 'text',
          content: '上文讨论了连接超时问题',
        },
      ],
      quotedMessages: [
        {
          messageId: 'om_secret_quote',
          senderId: 'ou_secret_quote_sender',
          senderName: '王五',
          createdAt: '2026-07-31T00:01:00.000Z',
          rawContentType: 'text',
          content: '被引用的错误日志',
        },
      ],
      interactiveCards: [{ messageId: 'om_secret_card', content: { title: '用户选择' } }],
      comment: {
        commentScopeId: 'comment_secret_scope',
        isWholeDocument: false,
        docsLink: 'https://example.test/doc',
        question: '评论中的问题',
        quote: '评论引用的正文',
      },
      attachments: [
        {
          path: 'C:/workspace/error.log',
          kind: 'file',
          hash: 'secret_hash',
          size: 42,
          mime: 'text/plain',
          sourceMessageId: 'om_secret_attachment',
        },
      ],
    });

    expect(prompt).not.toContain('<bridge_context>');
    expect(prompt).not.toContain('<bridge_instructions>');
    expect(prompt).not.toContain('oc_secret_chat');
    expect(prompt).not.toContain('ou_secret_sender');
    expect(prompt).not.toContain('omt_secret_thread');
    expect(prompt).not.toContain('om_secret_');
    expect(prompt).not.toContain('comment_secret_scope');
    expect(prompt).not.toContain('secret_hash');
    expect(prompt).not.toContain('这条桥接器内部指令不应进入对话输入');

    expect(prompt).toContain('请帮我检查这个错误');
    expect(prompt).toContain('上文讨论了连接超时问题');
    expect(prompt).toContain('被引用的错误日志');
    expect(prompt).toContain('用户选择');
    expect(prompt).toContain('评论中的问题');
    expect(prompt).toContain('评论引用的正文');
    expect(prompt).toContain('C:/workspace/error.log');
  });
});
