/**
 * 本文件验证项目级 FIFO 互斥锁，确保不同聊天 scope 不会并发写同一项目。
 */

import { describe, expect, it } from 'vitest';
import { ProjectMutex } from '../../../src/project/mutex';

describe('ProjectMutex', () => {
  it('serves the same project in FIFO order and releases idempotently', async () => {
    const mutex = new ProjectMutex();
    const first = await mutex.acquire('project-a');
    const order: string[] = [];
    const second = mutex.acquire('project-a').then((release) => {
      order.push('second');
      release();
    });
    const third = mutex.acquire('project-a').then((release) => {
      order.push('third');
      release();
    });

    await Promise.resolve();
    expect(order).toEqual([]);
    first();
    first();
    await Promise.all([second, third]);
    expect(order).toEqual(['second', 'third']);
  });

  it('allows unrelated projects to proceed independently', async () => {
    const mutex = new ProjectMutex();
    const first = await mutex.acquire('project-a');
    const other = await mutex.acquire('project-b');
    other();
    first();
  });
});

