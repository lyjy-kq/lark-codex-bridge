import type { NormalizedMessage } from '@larksuite/channel';
import { log } from '../core/logger';

interface PendingEntry {
  messages: NormalizedMessage[];
  timer?: NodeJS.Timeout;
}

export type FlushHandler = (scope: string, batch: NormalizedMessage[]) => void;

/** 描述一次入队操作的结果，便于向用户反馈队列已满。 */
export interface PendingPushResult {
  /** 是否成功加入队列。 */
  accepted: boolean;
  /** 入队后当前 scope 的消息数量。 */
  size: number;
}

/** 描述待处理队列的运行边界。 */
export interface PendingQueueOptions {
  /** 每个 scope 的最大积压消息数；可以动态读取配置。 */
  maxMessages?: number | (() => number);
}

/**
 * Per-scope debounce queue. `scope` is the session scope string (typically
 * `chatId` for p2p / regular group, `chatId:threadId` for topic groups).
 * Accumulates messages within the same scope inside a quiet window, then
 * flushes as a single batch.
 *
 * `block(scope)` pauses the debounce timer while an agent run is active on
 * that scope — pushed messages still accumulate but no flush fires until
 * `unblock(scope)`, which arms a fresh quiet window.
 *
 * Commands should bypass this queue — they're cheap and should be responsive.
 */
export class PendingQueue {
  private readonly map = new Map<string, PendingEntry>();
  private readonly blocked = new Set<string>();
  private readonly delayMs: number;
  private readonly onFlush: FlushHandler;
  private readonly maxMessages: number | (() => number);

  constructor(delayMs: number, onFlush: FlushHandler, options: PendingQueueOptions = {}) {
    this.delayMs = delayMs;
    this.onFlush = onFlush;
    this.maxMessages = options.maxMessages ?? 50;
  }

  push(scope: string, msg: NormalizedMessage): number {
    return this.tryPush(scope, msg).size;
  }

  /** 尝试入队并在达到 scope 上限时拒绝新消息。 */
  tryPush(scope: string, msg: NormalizedMessage): PendingPushResult {
    const maxMessages = this.resolveMaxMessages();
    const existing = this.map.get(scope);
    if (existing) {
      if (existing.messages.length >= maxMessages) {
        log.warn('queue', 'overflow', { scope, queued: existing.messages.length, maxMessages });
        return { accepted: false, size: existing.messages.length };
      }
      if (existing.timer) clearTimeout(existing.timer);
      existing.messages.push(msg);
      existing.timer = this.blocked.has(scope) ? undefined : this.armTimer(scope);
      return { accepted: true, size: existing.messages.length };
    }
    this.map.set(scope, {
      messages: [msg],
      timer: this.blocked.has(scope) ? undefined : this.armTimer(scope),
    });
    return { accepted: true, size: 1 };
  }

  cancel(scope: string): NormalizedMessage[] {
    const entry = this.map.get(scope);
    if (!entry) return [];
    if (entry.timer) clearTimeout(entry.timer);
    this.map.delete(scope);
    return entry.messages;
  }

  cancelAll(): void {
    for (const entry of this.map.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.map.clear();
    this.blocked.clear();
  }

  /** Pause the debounce timer; pushed messages keep accumulating. */
  block(scope: string): void {
    if (this.blocked.has(scope)) return;
    this.blocked.add(scope);
    const entry = this.map.get(scope);
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    log.info('queue', 'blocked', { scope, queued: entry?.messages.length ?? 0 });
  }

  /** Resume the debounce timer; arms a fresh quiet window if anything queued. */
  unblock(scope: string): void {
    if (!this.blocked.has(scope)) return;
    this.blocked.delete(scope);
    const entry = this.map.get(scope);
    log.info('queue', 'unblocked', { scope, queued: entry?.messages.length ?? 0 });
    if (!entry || entry.messages.length === 0) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = this.armTimer(scope);
  }

  private armTimer(scope: string): NodeJS.Timeout {
    return setTimeout(() => this.flush(scope), this.delayMs);
  }

  /** 解析并限制队列上限，防止动态配置写入非法值。 */
  private resolveMaxMessages(): number {
    const raw = typeof this.maxMessages === 'function' ? this.maxMessages() : this.maxMessages;
    if (!Number.isFinite(raw) || raw < 1) return 1;
    return Math.min(Math.floor(raw), 500);
  }

  private flush(scope: string): void {
    const entry = this.map.get(scope);
    if (!entry) return;
    this.map.delete(scope);
    try {
      this.onFlush(scope, entry.messages);
    } catch (err) {
      log.fail('queue', err, { scope, batchSize: entry.messages.length });
    }
  }
}
