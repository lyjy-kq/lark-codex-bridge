import { log, reportMetric } from '../core/logger';

/** 表示全局运行等待队列已经达到安全上限。 */
export class ProcessPoolQueueFullError extends Error {
  /** 创建带有当前队列边界说明的错误。 */
  public constructor(maxWaiting: number) {
    super(`process pool waiting queue is full: ${maxWaiting}`);
    this.name = 'ProcessPoolQueueFullError';
  }
}

/**
 * FIFO concurrency cap for claude runs. Especially useful in topic-group
 * scenarios where each topic spawns its own run — without a cap, a single
 * busy group could trivially explode to dozens of concurrent claude
 * subprocesses, drowning RAM and Anthropic API rate limit.
 *
 * Use:
 *   const pool = new ProcessPool();
 *   const release = await pool.acquire();
 *   try { ... } finally { release(); }
 *
 * The cap is read fresh each `acquire()`, so `/config maxConcurrentRuns`
 * takes effect for the next run that asks for a slot.
 */
export class ProcessPool {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  /** Snapshot of the cap captured at the moment acquire() decided to wait. */
  private cap: () => number;

  /** 等待中的运行最大数量。 */
  private readonly maxWaiting: number | (() => number);

  constructor(cap: () => number, maxWaiting: number | (() => number) = 100) {
    this.cap = cap;
    this.maxWaiting = maxWaiting;
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.cap()) {
      this.active++;
      log.info('pool', 'acquired', { active: this.active, cap: this.cap() });
      reportMetric('pool_active', this.active);
      return () => this.release();
    }
    const waiting = this.waiters.length + 1;
    const maxWaiting = this.resolveMaxWaiting();
    if (waiting > maxWaiting) {
      log.warn('pool', 'queue-overflow', {
        active: this.active,
        cap: this.cap(),
        waiting: this.waiters.length,
        maxWaiting,
      });
      throw new ProcessPoolQueueFullError(maxWaiting);
    }
    log.info('pool', 'wait', { active: this.active, cap: this.cap(), waiting });
    reportMetric('pool_waiting', waiting);
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active++;
    log.info('pool', 'acquired', { active: this.active, cap: this.cap() });
    reportMetric('pool_active', this.active);
    return () => this.release();
  }

  tryAcquire(): (() => void) | undefined {
    if (this.active >= this.cap()) {
      log.info('pool', 'full', { active: this.active, cap: this.cap() });
      return undefined;
    }
    this.active++;
    log.info('pool', 'acquired', { active: this.active, cap: this.cap() });
    return () => this.release();
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    log.info('pool', 'released', { active: this.active });
    reportMetric('pool_active', this.active);
    // Wake the next waiter if there's headroom. If cap was just lowered
    // via /config, this naturally throttles by not waking.
    if (this.active < this.cap() && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (next) next();
    }
  }

  snapshot(): { active: number; waiting: number; cap: number } {
    return { active: this.active, waiting: this.waiters.length, cap: this.cap() };
  }

  /** 解析等待队列上限，防止动态值造成无界积压。 */
  private resolveMaxWaiting(): number {
    const raw = typeof this.maxWaiting === 'function' ? this.maxWaiting() : this.maxWaiting;
    if (!Number.isFinite(raw) || raw < 0) return 0;
    return Math.min(Math.floor(raw), 1_000);
  }
}
