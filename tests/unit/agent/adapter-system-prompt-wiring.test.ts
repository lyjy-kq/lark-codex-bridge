/**
 * 本文件验证 agent 系统提示词在 Claude 和 Codex app-server 中的注入位置。
 */

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => ({
  spawnProcess: vi.fn(),
}));

vi.mock('../../../src/platform/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/platform/spawn')>();
  return { ...actual, spawnProcess: spawnMock.spawnProcess };
});

import { buildBridgeSystemPrompt } from '../../../src/agent/bridge-system-prompt';
import {
  buildThreadRequest,
  buildTurnStartRequest,
} from '../../../src/agent/codex/app-server';
import { ClaudeAdapter } from '../../../src/agent/claude/adapter';

/** 描述 Claude 测试子进程需要提供的标准 IO 和生命周期字段。 */
interface FakeChild extends EventEmitter {
  /** 测试进程 ID。 */
  pid: number;
  /** 测试进程标准输入。 */
  stdin: PassThrough;
  /** 测试进程标准输出。 */
  stdout: PassThrough;
  /** 测试进程标准错误。 */
  stderr: PassThrough;
  /** 测试进程退出码。 */
  exitCode: number | null;
  /** 测试进程退出信号。 */
  signalCode: NodeJS.Signals | null;
  /** 测试进程终止方法。 */
  kill: ReturnType<typeof vi.fn>;
}

beforeEach(() => {
  spawnMock.spawnProcess.mockReset();
});

describe('ClaudeAdapter system prompt wiring', () => {
  it('appends the identity-aware bridge system prompt via a temp file after setBotIdentity', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(await readAll(child.stdin)).toBe('hi');
    expect(systemPromptFileContent()).toBe(
      buildBridgeSystemPrompt({ openId: 'ou_bot_self', name: 'Bridge' }),
    );
  });

  it('falls back to the base system prompt when no identity was set', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(await readAll(child.stdin)).toBe('hi');
    expect(systemPromptFileContent()).toBe(buildBridgeSystemPrompt(undefined));
  });

  /** 读取 Claude 适配器临时系统提示词文件。 */
  function systemPromptFileContent(): string {
    const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
    const flagIndex = args.indexOf('--append-system-prompt-file');
    expect(flagIndex).toBeGreaterThan(-1);
    expect(args).not.toContain('--append-system-prompt');
    return readFileSync(args[flagIndex + 1] as string, 'utf8');
  }
});

describe('Codex app-server system prompt wiring', () => {
  it('places the identity-aware bridge prompt in thread/start and user text in turn/start', () => {
    const systemPrompt = buildBridgeSystemPrompt({ openId: 'ou_bot_self', name: 'Bridge' });
    const threadRequest = buildThreadRequest(1, {
      cwd: '/tmp',
      sandbox: 'read-only',
      systemPrompt,
    });
    const turnRequest = buildTurnStartRequest(2, 'thread-1', 'hi', [], 'gpt-live', 'high');

    expect(threadRequest.params.baseInstructions).toBe(systemPrompt);
    expect(turnRequest.params.input).toEqual([
      { type: 'text', text: 'hi', text_elements: [] },
    ]);
    expect(turnRequest.params).toMatchObject({ model: 'gpt-live', effort: 'high' });
  });

  it('uses the base bridge prompt when no bot identity is available', () => {
    const threadRequest = buildThreadRequest(1, {
      cwd: '/tmp',
      sandbox: 'read-only',
      systemPrompt: buildBridgeSystemPrompt(undefined),
    });

    expect(threadRequest.params.baseInstructions).toBe(buildBridgeSystemPrompt(undefined));
  });
});

/** 创建供 Claude 适配器测试使用的可控子进程替身。 */
function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = 0;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

/** 读取 PassThrough 中已经写入的完整文本。 */
async function readAll(stream: PassThrough): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
