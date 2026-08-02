/**
 * 本文件实现桥接器入口消息的有界幂等去重。
 *
 * 飞书 WebSocket 重连或上游重试可能让同一个 message_id 到达多次；如果
 * 不在进入命令、队列和 Codex 之前拦截，重复事件会造成重复执行。去重表
 * 使用带 TTL 的 LRU 近似结构，并持久化到 profile 私有文件以覆盖重启。
 */

import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from '../platform/atomic-write';
import { log } from '../core/logger';

interface StoredMessageId {
  /** 飞书消息 ID。 */
  id: string;
  /** 首次被桥接器接收的时间。 */
  seenAt: number;
}

/** 描述消息幂等表的可选资源边界。 */
export interface MessageIdDeduperOptions {
  /** 最多保留的消息 ID 数量。 */
  maxEntries?: number;
  /** 消息 ID 的有效期。 */
  ttlMs?: number;
}

/** 在进程内原子领取消息 ID，并异步持久化领取结果。 */
export class MessageIdDeduper {
  /** 消息 ID 到首次接收时间的有序表。 */
  private readonly entries = new Map<string, number>();

  /** 持久化文件路径；未提供时仅使用内存去重。 */
  private readonly path: string | undefined;

  /** 消息表的最大条目数。 */
  private readonly maxEntries: number;

  /** 消息 ID 的有效期。 */
  private readonly ttlMs: number;

  /** 串行化文件写入，避免并发事件覆盖彼此结果。 */
  private saving: Promise<void> = Promise.resolve();

  /** 创建消息幂等表。 */
  public constructor(path?: string, options: MessageIdDeduperOptions = {}) {
    this.path = path;
    this.maxEntries = clampInteger(options.maxEntries ?? 10_000, 100, 100_000);
    this.ttlMs = clampInteger(options.ttlMs ?? 24 * 60 * 60 * 1000, 60_000, 30 * 24 * 60 * 60 * 1000);
  }

  /** 从磁盘恢复未过期的消息 ID；损坏文件按空表处理并记录诊断。 */
  public async load(now = Date.now()): Promise<void> {
    if (!this.path) return;
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as unknown;
      if (!Array.isArray(raw)) return;
      const entries = raw
        .map(normalizeEntry)
        .filter((entry): entry is StoredMessageId => Boolean(entry))
        .sort((left, right) => left.seenAt - right.seenAt);
      for (const entry of entries) {
        if (now - entry.seenAt <= this.ttlMs) this.entries.set(entry.id, entry.seenAt);
      }
      this.trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      log.warn('idempotency', 'message-id-load-failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      this.entries.clear();
    }
  }

  /** 领取首次出现的消息 ID；返回 false 表示该消息已经处理过。 */
  public claim(messageId: string, now = Date.now()): boolean {
    const id = messageId.trim();
    if (!id) return true;
    this.prune(now);
    if (this.entries.has(id)) return false;
    this.entries.set(id, now);
    this.trim();
    this.schedulePersist();
    return true;
  }

  /** 返回当前去重表条目数，供状态和测试诊断使用。 */
  public size(): number {
    return this.entries.size;
  }

  /** 等待已排队的持久化操作完成。 */
  public async flush(): Promise<void> {
    await this.saving;
  }

  /** 删除过期条目。 */
  private prune(now: number): void {
    for (const [id, seenAt] of this.entries) {
      if (now - seenAt > this.ttlMs) this.entries.delete(id);
    }
  }

  /** 从最早条目开始裁剪，确保内存和文件大小有界。 */
  private trim(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (!oldest) return;
      this.entries.delete(oldest);
    }
  }

  /** 串行写入幂等表；写入失败不影响当前消息处理。 */
  private schedulePersist(): void {
    if (!this.path) return;
    this.saving = this.saving
      .then(async () => {
        const payload: StoredMessageId[] = [...this.entries].map(([id, seenAt]) => ({ id, seenAt }));
        await writeFileAtomic(this.path!, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
      })
      .catch((err: unknown) => {
        log.warn('idempotency', 'message-id-persist-failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }
}

/** 将任意配置值收敛到指定整数范围。 */
function clampInteger(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}

/** 校验磁盘中的单条消息 ID 记录。 */
function normalizeEntry(value: unknown): StoredMessageId | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Partial<StoredMessageId>;
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.seenAt !== 'number' || !Number.isFinite(raw.seenAt)) {
    return undefined;
  }
  return { id: raw.id, seenAt: raw.seenAt };
}
