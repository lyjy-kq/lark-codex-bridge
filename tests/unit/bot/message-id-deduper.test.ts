/**
 * 本文件验证飞书消息 ID 幂等表的去重、TTL、容量边界和重启恢复。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { MessageIdDeduper } from '../../../src/bot/message-id-deduper.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('MessageIdDeduper', () => {
  it('rejects duplicate IDs and persists them for a later process', async () => {
    const file = await tempFile();
    const first = new MessageIdDeduper(file, { ttlMs: 60_000 });

    expect(first.claim('message-1', 1_000)).toBe(true);
    expect(first.claim('message-1', 2_000)).toBe(false);
    await first.flush();

    const restored = new MessageIdDeduper(file, { ttlMs: 60_000 });
    await restored.load(3_000);
    expect(restored.claim('message-1', 3_000)).toBe(false);
  });

  it('allows an expired ID to be processed again', async () => {
    const file = await tempFile();
    const deduper = new MessageIdDeduper(file, { ttlMs: 60_000 });

    expect(deduper.claim('message-expiring', 1_000)).toBe(true);
    expect(deduper.claim('message-expiring', 61_001)).toBe(true);
    await deduper.flush();
  });

  it('keeps the in-memory and persisted table bounded', async () => {
    const file = await tempFile();
    const deduper = new MessageIdDeduper(file, { maxEntries: 100 });

    for (let index = 0; index < 101; index++) {
      expect(deduper.claim(`message-${index}`, index + 1)).toBe(true);
    }
    expect(deduper.size()).toBe(100);
    await deduper.flush();

    const restored = new MessageIdDeduper(file, { maxEntries: 100 });
    await restored.load(10_000);
    expect(restored.size()).toBe(100);
    expect(restored.claim('message-0', 10_001)).toBe(true);
    expect(restored.claim('message-100', 10_002)).toBe(false);
    await restored.flush();
  });
});

/** 创建当前测试独占的持久化文件路径。 */
async function tempFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'message-id-deduper-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'message-ids.json');
}
