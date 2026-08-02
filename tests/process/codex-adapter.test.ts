/**
 * 本文件验证 Codex app-server 适配器的真实子进程契约。
 *
 * 测试替身通过 JSON-RPC over stdio 模拟 Codex app-server，覆盖初始化、
 * thread 创建与恢复、turn 事件、环境变量、审批拒绝、异常退出和中断。
 */

import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAdapter } from '../../src/agent/codex/adapter.js';
import type { AgentEvent } from '../../src/agent/types.js';

/** 描述 app-server 测试替身的文件路径。 */
interface FakeBinary {
  /** 可执行的测试替身路径。 */
  path: string;
  /** 测试替身临时目录。 */
  dir: string;
  /** 测试替身记录 JSON-RPC 消息的路径。 */
  recordPath: string;
}

/** 描述测试替身最终写入的环境变量记录。 */
interface FakeEnvironment {
  /** 桥接器环境标记。 */
  LARK_CHANNEL?: string;
  /** 桥接器 profile 名称。 */
  LARK_CHANNEL_PROFILE?: string;
  /** 桥接器配置根目录。 */
  LARK_CHANNEL_HOME?: string;
  /** 当前 profile 的 lark-cli 配置路径。 */
  LARK_CHANNEL_CONFIG?: string;
  /** 当前 profile 的 lark-cli 私有配置目录。 */
  LARKSUITE_CLI_CONFIG_DIR?: string;
  /** Codex 状态目录。 */
  CODEX_HOME?: string;
  /** 用于确认继承环境变量的测试值。 */
  APP_SECRET?: string;
}

/** 描述测试替身记录的启动信息和 JSON-RPC 消息。 */
interface FakeRecord {
  /** 测试替身收到的启动参数。 */
  argv: string[];
  /** 测试替身的工作目录。 */
  cwd: string;
  /** 测试替身收到的 JSON-RPC 消息。 */
  messages: Array<Record<string, unknown>>;
  /** 桥接器是否先关闭了 app-server 的标准输入。 */
  stdinClosed: boolean;
  /** 测试替身看到的环境变量。 */
  env: FakeEnvironment;
}

/** 描述 app-server 测试替身需要模拟的行为。 */
interface FakeServerOptions {
  /** 返回给 thread/start 或 thread/resume 的线程 ID。 */
  threadId?: string;
  /** thread/start 在从不可恢复 thread 回退时返回的线程 ID。 */
  freshThreadId?: string;
  /** thread/resume 需要返回的协议错误文本。 */
  resumeError?: string;
  /** 返回给 turn/start 的回合 ID。 */
  turnId?: string;
  /** turn 开始后发送的通知。 */
  notifications?: unknown[];
  /** turn 开始后发送的 JSON-RPC server request。 */
  serverRequest?: Record<string, unknown>;
  /** 进程退出前写入标准错误的内容。 */
  stderr?: string;
  /** 是否在 turn/start 后以指定退出码退出。 */
  exitCode?: number;
  /** 发送通知或退出前等待的毫秒数。 */
  delayMs?: number;
}

describe('CodexAdapter app-server process contract', () => {
  const cleanup: string[] = [];
  const oldCodexHome = process.env.CODEX_HOME;
  const oldAppSecret = process.env.APP_SECRET;

  afterEach(async () => {
    if (oldCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = oldCodexHome;
    }
    if (oldAppSecret === undefined) {
      delete process.env.APP_SECRET;
    } else {
      process.env.APP_SECRET = oldAppSecret;
    }
    await Promise.all(
      cleanup.splice(0).map((dir) =>
        rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
      ),
    );
  });

  it('starts app-server, initializes it, creates a thread, and starts a turn', async () => {
    process.env.CODEX_HOME = '/outer/codex-home';
    process.env.APP_SECRET = 'inherited-secret';
    const fake = await createFakeCodexAppServer({
      threadId: 'thread-fresh',
      turnId: 'turn-fresh',
      notifications: [
        {
          method: 'item/agentMessage/delta',
          params: { itemId: 'message-1', delta: 'hello user' },
        },
        {
          method: 'item/completed',
          params: {
            item: { id: 'message-1', type: 'agentMessage', text: 'hello user' },
          },
        },
        {
          method: 'turn/completed',
          params: {
            threadId: 'thread-fresh',
            turn: { id: 'turn-fresh', status: 'completed' },
          },
        },
      ],
    });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      sandbox: 'read-only',
    }).run({
      runId: 'run-fresh',
      prompt: 'hello from lark',
      cwd,
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'thread-fresh' },
      { type: 'text', delta: 'hello user' },
      { type: 'final_text', content: 'hello user' },
      { type: 'done', threadId: 'thread-fresh', terminationReason: 'normal' },
    ]);

    const record = await readRecord(fake.recordPath);
    expect(await realpath(record.cwd)).toBe(cwd);
    expect(record.stdinClosed).toBe(true);
    expect(record.argv).toEqual(['app-server', '--listen', 'stdio://']);
    expect(record.env).toMatchObject({
      LARK_CHANNEL: '1',
      CODEX_HOME: '/outer/codex-home',
      APP_SECRET: 'inherited-secret',
    });

    const initialize = findMessage(record, 'initialize');
    expect(initialize.params).toMatchObject({
      clientInfo: { name: 'lark-channel-bridge' },
    });
    expect(findMessage(record, 'initialized')).toBeDefined();

    const threadStart = findMessage(record, 'thread/start');
    expect(threadStart.params).toMatchObject({
      cwd,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      ephemeral: false,
      sessionStartSource: 'startup',
      threadSource: 'lark-channel-bridge',
    });
    expect(String((threadStart.params as Record<string, unknown>).baseInstructions)).toContain(
      'lark-channel-bridge 运行约定',
    );

    const turnStart = findMessage(record, 'turn/start');
    expect(turnStart.params).toMatchObject({
      threadId: 'thread-fresh',
      input: [
        {
          type: 'text',
          text: 'hello from lark',
          text_elements: [],
        },
      ],
    });
  });

  it('injects the bridge profile environment and preserves Codex overrides', async () => {
    process.env.CODEX_HOME = '/outer/codex-home';
    const fake = await createFakeCodexAppServer({
      notifications: [
        {
          method: 'turn/completed',
          params: { turn: { id: 'turn-env', status: 'completed' } },
        },
      ],
    });
    cleanup.push(fake.dir);
    const rootDir = join(fake.dir, 'channel-home');
    const configPath = join(rootDir, 'config.custom.json');
    const larkCliConfigDir = join(rootDir, 'profiles', 'codex-dev', 'lark-cli');
    const larkCliSourceConfigFile = join(
      rootDir,
      'profiles',
      'codex-dev',
      'lark-cli-source',
      'config.json',
    );

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      larkChannel: {
        profile: 'codex-dev',
        rootDir,
        configPath,
        larkCliConfigDir,
        larkCliSourceConfigFile,
      },
    }).run({
      runId: 'run-profile-env',
      prompt: 'profile',
      cwd: await realpath(fake.dir),
    });

    await collect(run.events);
    const record = await readRecord(fake.recordPath);
    expect(record.env).toMatchObject({
      LARK_CHANNEL: '1',
      LARK_CHANNEL_PROFILE: 'codex-dev',
      LARK_CHANNEL_HOME: rootDir,
      LARK_CHANNEL_CONFIG: larkCliSourceConfigFile,
      LARKSUITE_CLI_CONFIG_DIR: larkCliConfigDir,
      CODEX_HOME: '/outer/codex-home',
    });
  });

  it('leaves CODEX_HOME unset by default so Codex can use the user login', async () => {
    delete process.env.CODEX_HOME;
    const fake = await createFakeCodexAppServer({
      notifications: [
        {
          method: 'turn/completed',
          params: { turn: { id: 'turn-home', status: 'completed' } },
        },
      ],
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
    }).run({
      runId: 'run-default-home',
      prompt: 'home',
      cwd: await realpath(fake.dir),
    });

    await collect(run.events);
    const record = await readRecord(fake.recordPath);
    expect(record.env.CODEX_HOME).toBeUndefined();
  });

  it('resumes a thread, passes model, reasoning effort and image input through JSON-RPC', async () => {
    const fake = await createFakeCodexAppServer({
      threadId: 'thread-old',
      turnId: 'turn-resume',
      notifications: [
        {
          method: 'turn/completed',
          params: {
            threadId: 'thread-old',
            turn: { id: 'turn-resume', status: 'completed' },
          },
        },
      ],
    });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);
    const image = join(fake.dir, 'image.png');

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      sandbox: 'workspace-write',
    }).run({
      runId: 'run-resume',
      prompt: 'continue',
      cwd,
      threadId: 'thread-old',
      model: 'gpt-5-codex',
      reasoningEffort: 'high',
      images: [image],
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'thread-old' },
      { type: 'done', threadId: 'thread-old', terminationReason: 'normal' },
    ]);

    const record = await readRecord(fake.recordPath);
    expect(record.argv).toEqual(['app-server', '--listen', 'stdio://']);
    const threadResume = findMessage(record, 'thread/resume');
    expect(threadResume.params).toMatchObject({
      threadId: 'thread-old',
      cwd,
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
      model: 'gpt-5-codex',
      excludeTurns: true,
    });
    const turnStart = findMessage(record, 'turn/start');
    expect(turnStart.params).toMatchObject({
      threadId: 'thread-old',
      model: 'gpt-5-codex',
      effort: 'high',
      input: [
        { type: 'text', text: 'continue', text_elements: [] },
        { type: 'localImage', path: image },
      ],
    });
  });

  /** 验证持久 thread 缺失时会在当前回合透明切换到新 thread。 */
  it('starts a fresh thread when resuming a missing thread reports thread not found', async () => {
    const fake = await createFakeCodexAppServer({
      threadId: 'thread-old',
      freshThreadId: 'thread-recreated',
      resumeError: 'thread not found: thread-old',
      notifications: [
        {
          method: 'turn/completed',
          params: {
            threadId: 'thread-recreated',
            turn: { id: 'turn-recreated', status: 'completed' },
          },
        },
      ],
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
      runId: 'run-recreate-empty-thread',
      prompt: 'continue after clear',
      cwd: await realpath(fake.dir),
      threadId: 'thread-old',
    });

    await expect(collect(run.events)).resolves.toEqual([
      { type: 'system', threadId: 'thread-recreated' },
      { type: 'done', threadId: 'thread-recreated', terminationReason: 'normal' },
    ]);

    const record = await readRecord(fake.recordPath);
    expect(findMessage(record, 'thread/resume').params).toMatchObject({
      threadId: 'thread-old',
    });
    expect(findMessage(record, 'thread/start').params).toMatchObject({
      sessionStartSource: 'startup',
    });
    expect(findMessage(record, 'turn/start').params).toMatchObject({
      threadId: 'thread-recreated',
    });
  });

  it('uses the per-run sandbox, model and clear session source', async () => {
    const fake = await createFakeCodexAppServer({
      threadId: 'thread-clear',
      notifications: [
        {
          method: 'turn/completed',
          params: { threadId: 'thread-clear', turn: { id: 'turn-clear', status: 'completed' } },
        },
      ],
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      sandbox: 'danger-full-access',
      ignoreUserConfig: true,
      ignoreRules: true,
    }).run({
      runId: 'run-clear',
      prompt: 'fresh',
      cwd: await realpath(fake.dir),
      model: 'gpt-5-codex',
      sandbox: 'read-only',
      threadStartSource: 'clear',
    });

    await collect(run.events);
    const record = await readRecord(fake.recordPath);
    expect(record.argv).toEqual(['app-server', '--listen', 'stdio://']);
    expect(findMessage(record, 'thread/start').params).toMatchObject({
      sandbox: 'read-only',
      model: 'gpt-5-codex',
      sessionStartSource: 'clear',
    });
    expect(findMessage(record, 'turn/start').params).toMatchObject({
      model: 'gpt-5-codex',
    });
  });

  it('uses a profile-configured Codex home or a profile-local home when requested', async () => {
    const configured = await createFakeCodexAppServer({
      notifications: [
        { method: 'turn/completed', params: { turn: { status: 'completed' } } },
      ],
    });
    cleanup.push(configured.dir);
    const configuredHome = join(configured.dir, 'custom-codex-home');
    const configuredRun = new CodexAdapter({
      binary: configured.path,
      profileStateDir: configured.dir,
      codexHome: configuredHome,
    }).run({
      runId: 'run-configured-home',
      prompt: 'home',
      cwd: await realpath(configured.dir),
    });
    await collect(configuredRun.events);
    expect((await readRecord(configured.recordPath)).env.CODEX_HOME).toBe(configuredHome);

    process.env.CODEX_HOME = '/outer/codex-home';
    const local = await createFakeCodexAppServer({
      notifications: [
        { method: 'turn/completed', params: { turn: { status: 'completed' } } },
      ],
    });
    cleanup.push(local.dir);
    const localRun = new CodexAdapter({
      binary: local.path,
      profileStateDir: local.dir,
      inheritCodexHome: false,
    }).run({
      runId: 'run-local-home',
      prompt: 'home',
      cwd: await realpath(local.dir),
    });
    await collect(localRun.events);
    expect((await readRecord(local.recordPath)).env.CODEX_HOME).toBe(
      join(local.dir, 'codex-home'),
    );
  });

  it('rejects unsupported approval requests and continues the turn', async () => {
    const fake = await createFakeCodexAppServer({
      serverRequest: {
        id: 'approval-1',
        method: 'item/commandExecution/requestApproval',
        params: { reason: 'test approval' },
      },
      notifications: [
        {
          method: 'item/agentMessage/delta',
          params: { itemId: 'message-approval', delta: 'approved path' },
        },
        {
          method: 'item/completed',
          params: {
            item: { id: 'message-approval', type: 'agentMessage', text: 'approved path' },
          },
        },
        {
          method: 'turn/completed',
          params: { turn: { id: 'turn-approval', status: 'completed' } },
        },
      ],
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
    }).run({
      runId: 'run-approval',
      prompt: 'approval',
      cwd: await realpath(fake.dir),
    });

    await collect(run.events);
    const record = await waitForRecordedMessage(fake.recordPath, 'approval-1');
    const response = record.messages.find((message) => message.id === 'approval-1');
    expect(response).toMatchObject({
      id: 'approval-1',
      result: { decision: 'decline' },
    });
  });

  it('continues after a retryable error notification and waits for completion', async () => {
    const fake = await createFakeCodexAppServer({
      threadId: 'thread-retry',
      notifications: [
        {
          method: 'error',
          params: { error: { message: 'Reconnecting... 2/5' } },
        },
        {
          method: 'item/agentMessage/delta',
          params: { itemId: 'message-retry', delta: 'after retry' },
        },
        {
          method: 'item/completed',
          params: {
            item: { id: 'message-retry', type: 'agentMessage', text: 'after retry' },
          },
        },
        {
          method: 'turn/completed',
          params: {
            threadId: 'thread-retry',
            turn: { id: 'turn-retry', status: 'completed' },
          },
        },
      ],
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
    }).run({
      runId: 'run-retry',
      prompt: 'retry',
      cwd: await realpath(fake.dir),
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'thread-retry' },
      { type: 'text', delta: 'after retry' },
      { type: 'final_text', content: 'after retry' },
      { type: 'done', threadId: 'thread-retry', terminationReason: 'normal' },
    ]);
  });

  it('emits a failure when app-server exits before turn completion', async () => {
    const fake = await createFakeCodexAppServer({
      stderr: 'boom\n',
      exitCode: 42,
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
      runId: 'run-fail',
      prompt: 'fail',
      cwd: await realpath(fake.dir),
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'fake-thread' },
      {
        type: 'error',
        message: 'codex app-server failed: codex app-server exited with code 42: boom',
        terminationReason: 'failed',
      },
    ]);
  });

  it('reports interrupted termination and sends turn/interrupt before closing', async () => {
    const fake = await createFakeCodexAppServer({
      threadId: 'thread-stop',
      turnId: 'turn-stop',
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      stopGraceMs: 20,
    }).run({
      runId: 'run-stop',
      prompt: 'stop',
      cwd: await realpath(fake.dir),
    });
    const iterator = run.events[Symbol.asyncIterator]();

    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'system', threadId: 'thread-stop' },
    });
    const pendingEvent = iterator.next();
    await waitForMessage(fake.recordPath, 'turn/start');
    expect(await run.waitForExit(10)).toBe(false);
    await run.stop();
    expect(await pendingEvent).toEqual({
      done: false,
      value: { type: 'done', threadId: 'thread-stop', terminationReason: 'interrupted' },
    });
    await iterator.return?.();

    const record = await readRecord(fake.recordPath);
    expect(findMessage(record, 'turn/interrupt').params).toMatchObject({
      threadId: 'thread-stop',
      turnId: 'turn-stop',
    });
  });

  it('requires cwd to be resolved by policy before spawning', () => {
    expect(() =>
      new CodexAdapter({ binary: 'unused', profileStateDir: tmpdir() }).run({
        runId: 'run-no-cwd',
        prompt: 'hi',
      }),
    ).toThrow(/cwd is required/);
  });
});

/**
 * 收集适配器事件直到异步事件流结束。
 *
 * 参数：events 为适配器返回的统一事件流。
 * 注意：测试必须等待终止事件，确保 app-server 子进程已经进入清理流程。
 */
async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

/**
 * 创建一个模拟 Codex app-server 的 Node.js 子进程。
 *
 * 参数：options 控制 JSON-RPC 响应、通知、错误和退出行为。
 * 注意：测试替身使用 SIGTERM 退出，避免 Windows 测试结束后留下锁定目录。
 */
async function createFakeCodexAppServer(options: FakeServerOptions): Promise<FakeBinary> {
  const dir = await mkdtemp(join(tmpdir(), 'codex-app-server-test-'));
  const scriptPath = join(dir, 'app-server');
  const path = process.execPath;
  const recordPath = join(dir, 'record.json');
  const optionsJson = JSON.stringify(options);
  await writeFile(
    scriptPath,
    [
      'import { writeFileSync } from \"node:fs\";',
      'import { createInterface } from \"node:readline\";',
     'const options = ' + optionsJson + ';',
     'const messages = [];',
     'let stdinClosed = false;',
     'const recordPath = ' + JSON.stringify(recordPath) + ';',
    'function persist() {',
      '  writeFileSync(recordPath, JSON.stringify({',
      '    argv: ["app-server", ...process.argv.slice(2)],',
      '    cwd: process.cwd(),',
      '    messages,',
      '    stdinClosed,',
      '    env: {',
      '      LARK_CHANNEL: process.env.LARK_CHANNEL,',
      '      LARK_CHANNEL_PROFILE: process.env.LARK_CHANNEL_PROFILE,',
      '      LARK_CHANNEL_HOME: process.env.LARK_CHANNEL_HOME,',
      '      LARK_CHANNEL_CONFIG: process.env.LARK_CHANNEL_CONFIG,',
      '      LARKSUITE_CLI_CONFIG_DIR: process.env.LARKSUITE_CLI_CONFIG_DIR,',
      '      CODEX_HOME: process.env.CODEX_HOME,',
      '      APP_SECRET: process.env.APP_SECRET,',
      '    },',
      '  }));',
      '}',
      'function send(message) {',
      '  process.stdout.write(JSON.stringify(message) + \"\\n\");',
      '}',
      'function sendTurnMessages() {',
      '  for (const notification of options.notifications || []) send(notification);',
      '}',
      'const readline = createInterface({ input: process.stdin });',
      'readline.once(\"close\", () => { stdinClosed = true; persist(); });',
      'readline.on(\"line\", (line) => {',
      '  let message;',
      '  try { message = JSON.parse(line); } catch { return; }',
      '  messages.push(message);',
      '  persist();',
      '  if (options.serverRequest && message.id === options.serverRequest.id && !message.method) {',
      '    setTimeout(sendTurnMessages, 0);',
      '    return;',
      '  }',
      '  if (message.id === undefined || typeof message.method !== \"string\") return;',
      '  if (message.method === \"initialize\") {',
      '    send({ id: message.id, result: { userAgent: \"fake-codex\" } });',
      '    return;',
      '  }',
      '  if (message.method === \"thread/resume\" && options.resumeError) {',
      '    send({ id: message.id, error: { code: -32000, message: options.resumeError } });',
      '    return;',
      '  }',
      '  if (message.method === \"thread/start\" || message.method === \"thread/resume\") {',
      '    const threadId = message.method === \"thread/start\"',
      '      ? (options.freshThreadId || options.threadId || \"fake-thread\")',
      '      : (options.threadId || \"fake-thread\");',
      '    send({ id: message.id, result: { thread: { id: threadId } } });',
      '    return;',
      '  }',
      '  if (message.method === \"turn/start\") {',
      '    send({ id: message.id, result: { turn: { id: options.turnId || \"fake-turn\" } } });',
      '    if (options.stderr) process.stderr.write(options.stderr);',
      '    const delay = options.delayMs || 0;',
      '    if (typeof options.exitCode === \"number\") {',
      '      setTimeout(() => process.exit(options.exitCode), delay);',
      '    } else if (options.serverRequest) {',
      '      setTimeout(() => send(options.serverRequest), delay);',
      '    } else {',
      '      setTimeout(sendTurnMessages, delay);',
      '    }',
      '    return;',
      '  }',
      '  if (message.method === \"turn/interrupt\") {',
      '    send({ id: message.id, result: {} });',
      '    return;',
      '  }',
      '  send({ id: message.id, error: { code: -32601, message: \"unknown fake method\" } });',
      '});',
      'process.on(\"SIGTERM\", () => { persist(); process.exit(0); });',
      'persist();',
    ].join('\n'),
    'utf8',
  );
  return { path, dir, recordPath };
}

/**
 * 读取测试替身持久化的启动记录。
 *
 * 参数：path 为测试替身记录文件路径。
 * 注意：调用方必须先等待适配器事件流结束，避免读取到未完成记录。
 */
async function readRecord(path: string): Promise<FakeRecord> {
  return JSON.parse(await readFile(path, 'utf8')) as FakeRecord;
}

/**
 * 从启动记录中查找指定 JSON-RPC 方法。
 *
 * 参数：record 为进程记录，method 为目标方法名。
 * 注意：方法不存在时直接抛出，便于测试失败时定位协议缺口。
 */
function findMessage(record: FakeRecord, method: string): Record<string, unknown> {
  const message = record.messages.find((item) => item.method === method);
  if (!message) {
    throw new Error(
      'missing JSON-RPC message: ' + method + '\\n' + JSON.stringify(record.messages, null, 2),
    );
  }
  return message;
}

/**
 * 等待测试替身记录指定的 JSON-RPC 方法。
 *
 * 参数：path 为记录文件路径，method 为要等待的方法。
 * 注意：该等待用于驱动异步生成器到已知协议阶段，避免依赖固定睡眠。
 */
async function waitForMessage(path: string, method: string): Promise<FakeRecord> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const record = await readRecord(path);
      if (record.messages.some((message) => message.method === method)) {
        return record;
      }
    } catch {
      // 测试替身尚未创建记录文件，继续轮询。
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for JSON-RPC message: ' + method);
}

/**
 * 等待测试替身记录指定的 JSON-RPC 响应 ID。
 *
 * 参数：path 为记录文件路径，id 为要等待的响应 ID。
 * 注意：服务端请求的响应由桥接器异步写回，不能只依赖事件流结束判断落盘完成。
 */
async function waitForRecordedMessage(path: string, id: string): Promise<FakeRecord> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const record = await readRecord(path);
      if (record.messages.some((message) => message.id === id)) {
        return record;
      }
    } catch {
      // 测试替身尚未完成当前写入，继续轮询。
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for JSON-RPC response: ' + id);
}
