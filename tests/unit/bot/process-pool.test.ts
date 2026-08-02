/**
 * 本文件验证全局 Codex 运行池的并发上限和等待队列上限。
 */

import { describe, expect, it } from 'vitest';
import { ProcessPool, ProcessPoolQueueFullError } from '../../../src/bot/process-pool.js';

describe('ProcessPool', () => {
  it('rejects a waiter when the bounded waiting queue is full', async () => {
    const pool = new ProcessPool(() => 1, 1);
    const firstRelease = await pool.acquire();
    const secondReleasePromise = pool.acquire();

    await expect(pool.acquire()).rejects.toBeInstanceOf(ProcessPoolQueueFullError);
    expect(pool.snapshot()).toMatchObject({ active: 1, waiting: 1, cap: 1 });

    firstRelease();
    const secondRelease = await secondReleasePromise;
    expect(pool.snapshot()).toMatchObject({ active: 1, waiting: 0, cap: 1 });
    secondRelease();
    expect(pool.snapshot()).toMatchObject({ active: 0, waiting: 0, cap: 1 });
  });

  it('wakes waiters in FIFO order after a release', async () => {
    const pool = new ProcessPool(() => 1, 2);
    const firstRelease = await pool.acquire();
    const order: string[] = [];
    const second = pool.acquire().then((release) => {
      order.push('second');
      return release;
    });
    const third = pool.acquire().then((release) => {
      order.push('third');
      return release;
    });

    firstRelease();
    const secondRelease = await second;
    expect(order).toEqual(['second']);
    secondRelease();
    const thirdRelease = await third;
    expect(order).toEqual(['second', 'third']);
    thirdRelease();
  });
});
