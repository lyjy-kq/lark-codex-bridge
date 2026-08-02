/**
 * 本文件验证按聊天 scope 聚合的待处理消息队列不会无界增长。
 */

import type { NormalizedMessage } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PendingQueue } from '../../../src/bot/pending-queue.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('PendingQueue', () => {
  it('rejects messages after the configured per-scope limit', () => {
    vi.useFakeTimers();
    const flushed: NormalizedMessage[][] = [];
    const queue = new PendingQueue(100, (_scope, batch) => flushed.push(batch), {
      maxMessages: 2,
    });

    expect(queue.tryPush('scope-1', message('m-1'))).toEqual({ accepted: true, size: 1 });
    expect(queue.tryPush('scope-1', message('m-2'))).toEqual({ accepted: true, size: 2 });
    expect(queue.tryPush('scope-1', message('m-3'))).toEqual({ accepted: false, size: 2 });

    vi.advanceTimersByTime(100);
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.map((item) => item.messageId)).toEqual(['m-1', 'm-2']);
  });

  it('re-evaluates a dynamic limit for every intake', () => {
    vi.useFakeTimers();
    let maxMessages = 1;
    const queue = new PendingQueue(100, () => {}, { maxMessages: () => maxMessages });

    expect(queue.tryPush('scope-1', message('m-1')).accepted).toBe(true);
    expect(queue.tryPush('scope-1', message('m-2')).accepted).toBe(false);
    maxMessages = 2;
    expect(queue.tryPush('scope-1', message('m-3')).accepted).toBe(true);
  });
});

/** 创建供队列测试使用的最小飞书规范消息。 */
function message(messageId: string): NormalizedMessage {
  return {
    messageId,
    chatId: 'chat-1',
    chatType: 'p2p',
    senderId: 'user-1',
    senderName: 'User',
    content: messageId,
    resources: [],
  } as unknown as NormalizedMessage;
}
