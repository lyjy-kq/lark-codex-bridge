/**
 * 本文件验证 Codex app-server 子进程异常退出和 clear 会话边界。
 *
 * 测试通过真实 Node 子进程运行 CodexAdapter，并让 startChannel 处理统一
 * 事件流，确认异常不会丢失 SessionCatalog、项目角色摘要或 thread 状态。
 * 同时验证 clear 后首次新 thread 创建失败时标记保留，下一次成功运行时才消费该标记。
 */

import type { NormalizedMessage } from '@larksuite/channel';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexAdapter } from '../../../src/agent/codex/adapter.js';
import { createDefaultProfileConfig, type ProfileConfig } from '../../../src/config/profile-schema.js';
import type { AgentEvent } from '../../../src/agent/types.js';
import { startChannel } from '../../../src/bot/channel.js';
import { ProjectStore } from '../../../src/project/store.js';
import { SessionCatalog } from '../../../src/session/catalog.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeLarkChannel | undefined,
  createLarkChannel: vi.fn(() => sdkMock.channel as never),
}));

vi.mock('@larksuite/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@larksuite/channel')>();
  return { ...actual, createLarkChannel: sdkMock.createLarkChannel };
});

interface MessageHandlerMap {
  message?: (message: NormalizedMessage) => Promise<void> | void;
}

interface FakeLarkChannel {
  botIdentity: { openId: string; name: string };
  handlers: MessageHandlerMap;
  sent: Array<{ chatId: string; content: unknown; options?: unknown }>;
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    application: {
      v6: {
        application: {
          get: ReturnType<typeof vi.fn>;
        };
      };
    };
    im: {
      v1: {
        message: {
          get: ReturnType<typeof vi.fn>;
        };
        messageReaction: {
          create: ReturnType<typeof vi.fn>;
          delete: ReturnType<typeof vi.fn>;
        };
      };
    };
  };
  on(handlers: MessageHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
}

interface FakeCodexServer {
  root: string;
  workspace: string;
  profileDir: string;
  binary: string;
  statePath: string;
  readState(): Promise<FakeCodexState>;
  cleanup(): Promise<void>;
}

interface FakeCodexState {
  requests: Array<{ method: string; params?: Record<string, unknown> }>;
  threadStarts: number;
  turnStarts: number;
}

interface Harness {
  server: FakeCodexServer;
  channel: FakeLarkChannel;
  projectStore: ProjectStore;
  projectId: string;
  sessions: SessionStore;
  catalog: SessionCatalog;
  workspaces: WorkspaceStore;
  bridge: { disconnect(): Promise<void> };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('Codex process state recovery', () => {
  it('persists failure summary, project role thread, and active catalog state after abnormal exit', async () => {
    const harness = await createHarness({ exitTurnNumber: 1 });
    await harness.channel.handlers.message?.(message('om-crash', 'trigger crash'));

    await waitFor(() =>
      harness.channel.sent.some((item) => contentText(item.content).includes('agent 失败')),
    );
    await waitFor(() => Boolean(harness.projectStore.roleThread(harness.projectId, 'implementer')));
    await flushStores(harness);

    const roleThread = harness.projectStore.roleThread(harness.projectId, 'implementer');
    expect(roleThread).toMatchObject({
      threadId: 'thread-1',
      lastSummary: expect.stringContaining('失败'),
    });

    const activeEntries = harness.catalog.entries().filter((entry) => entry.status === 'active');
    expect(activeEntries).toHaveLength(1);
    expect(activeEntries[0]).toMatchObject({
      agentId: 'codex',
      threadId: 'thread-1',
      lastSummary: expect.stringContaining('codex app-server exited with code 42'),
    });

    const restoredCatalog = new SessionCatalog(join(harness.server.profileDir, 'catalog.json'));
    const restoredProjectStore = new ProjectStore(
      join(harness.server.profileDir, 'projects.json'),
      { allowedRoots: [harness.server.root] },
    );
    await Promise.all([restoredCatalog.load(), restoredProjectStore.load()]);
    expect(restoredCatalog.entries()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'active',
          threadId: 'thread-1',
          lastSummary: expect.stringContaining('失败'),
        }),
      ]),
    );
    expect(restoredProjectStore.roleThread(harness.projectId, 'implementer')).toMatchObject({
      threadId: 'thread-1',
      lastSummary: expect.stringContaining('失败'),
    });
    await Promise.all([restoredCatalog.flush(), restoredProjectStore.flush()]);
  });

  it('keeps clear after a failed first fresh run and consumes it after retry', async () => {
    const harness = await createHarness({ failThreadStartNumber: 2 });
    await harness.channel.handlers.message?.(message('om-before-clear', 'before clear'));
    await waitFor(() => harness.channel.sent.some((item) => contentText(item.content).includes('before clear')));

    await harness.channel.handlers.message?.(message('om-clear', '/clear'));
    await waitFor(() => harness.channel.sent.some((item) => contentText(item.content).includes('清空会话')));
    expect(harness.sessions.getRaw('oc_project')).toMatchObject({
      nextThreadStartSource: 'clear',
    });

    await harness.channel.handlers.message?.(message('om-after-clear-fails', 'after clear'));
    await waitFor(() => harness.channel.sent.some((item) => contentText(item.content).includes('agent 失败')));
    expect(harness.sessions.getRaw('oc_project')).toMatchObject({
      nextThreadStartSource: 'clear',
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 2_500));

    await harness.channel.handlers.message?.(message('om-after-clear-retry', 'after clear'));
    await waitFor(() => harness.channel.sent.filter((item) => contentText(item.content).includes('after clear')).length >= 1);
    expect(harness.sessions.getRaw('oc_project')).toBeUndefined();

    const roleThread = harness.projectStore.roleThread(harness.projectId, 'implementer');
    expect(roleThread).toMatchObject({ threadId: 'thread-3' });
    const state = await harness.server.readState();
    expect(state.requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          method: 'thread/start',
          params: expect.objectContaining({ sessionStartSource: 'clear' }),
        }),
      ]),
    );
    expect(state.threadStarts).toBe(3);
    await flushStores(harness);
  }, 20_000);
});

/** 创建一个使用真实 CodexAdapter 和 app-server 测试进程的桥接器。 */
async function createHarness(options: {
  exitTurnNumber?: number;
  failThreadStartNumber?: number;
}): Promise<Harness> {
  const server = await createFakeCodexServer(options);
  const projectStore = new ProjectStore(join(server.profileDir, 'projects.json'), {
    allowedRoots: [server.root],
  });
  const project = await projectStore.addProject('demo', server.workspace);
  projectStore.bindScope('oc_project', project.id, 'implementer');
  const sessions = new SessionStore(join(server.profileDir, 'sessions.json'));
  const catalog = new SessionCatalog(join(server.profileDir, 'catalog.json'));
  const workspaces = new WorkspaceStore(join(server.profileDir, 'workspaces.json'));
  const profileConfig = createProfileConfig(server, server.root);
  const agent = new CodexAdapter({
    binary: server.binary,
    profileStateDir: server.profileDir,
    sandbox: profileConfig.sandbox.defaultMode,
  });
  const channel = createFakeLarkChannel();
  sdkMock.channel = channel;
  const bridge = await startChannel({
    cfg: profileConfig,
    agent,
    sessions,
    sessionCatalog: catalog,
    workspaces,
    projectStore,
    controls: createControls(profileConfig, server.profileDir),
  });
  cleanups.push(async () => {
    await bridge.disconnect();
    await flushStores({ server, channel, projectStore, projectId: project.id, sessions, catalog, workspaces, bridge });
    await server.cleanup();
  });
  return {
    server,
    channel,
    projectStore,
    projectId: project.id,
    sessions,
    catalog,
    workspaces,
    bridge,
  };
}

/** 创建异常恢复测试使用的 Codex profile 配置。 */
function createProfileConfig(server: FakeCodexServer, allowedRoot: string): ProfileConfig {
  const profile = createDefaultProfileConfig({
    agentKind: 'codex',
    accounts: { app: { id: 'cli-test', secret: 'secret', tenant: 'feishu' } },
    access: {
      allowedChats: ['oc_project'],
      admins: ['ou-user'],
      requireMentionInGroup: false,
    },
    codex: { binaryPath: server.binary },
    preferences: { messageReply: 'text', messageReplyMigrated: true },
  });
  profile.projects = { allowedRoots: [allowedRoot] };
  profile.workspaces.default = server.workspace;
  return profile;
}

/** 创建最小化的 startChannel 控制对象。 */
function createControls(profileConfig: ProfileConfig, profileDir: string): {
  profile: string;
  profileConfig: ProfileConfig;
  botOwnerId: string;
  ownerRefreshState: 'ok';
  refreshOwner(): Promise<void>;
  restart(): Promise<void>;
  exit(): Promise<void>;
  configPath: string;
  cfg: ProfileConfig;
  processId: string;
} {
  return {
    profile: 'codex-process-test',
    profileConfig,
    botOwnerId: 'ou-owner',
    ownerRefreshState: 'ok',
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: join(profileDir, 'config.json'),
    cfg: profileConfig,
    processId: 'proc-codex-process-test',
  };
}

/** 创建测试用的飞书消息。 */
function message(messageId: string, content: string): NormalizedMessage {
  return {
    messageId,
    chatId: 'oc_project',
    chatType: 'group',
    senderId: 'ou-user',
    senderName: 'User',
    content,
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionedBot: true,
    createTime: 1_760_000_001_000,
  } as unknown as NormalizedMessage;
}

/** 创建供 startChannel 使用的最小飞书渠道替身。 */
function createFakeLarkChannel(): FakeLarkChannel {
  const handlers: MessageHandlerMap = {};
  const sent: FakeLarkChannel['sent'] = [];
  const channel: FakeLarkChannel = {
    botIdentity: { openId: 'ou-bot', name: 'Bridge' },
    handlers,
    sent,
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      application: {
        v6: {
          application: {
            get: vi.fn(async () => ({ data: { app: { owner: { owner_id: 'ou-owner' } } } })),
          },
        },
      },
      im: {
        v1: {
          message: {
            get: vi.fn(async () => ({ data: { items: [] } })),
          },
          messageReaction: {
            create: vi.fn(async () => ({ data: { reaction_id: 'reaction-1' } })),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    on(nextHandlers) {
      Object.assign(handlers, nextHandlers);
    },
    async connect() {},
    async disconnect() {},
    async getChatMode() {
      return 'group';
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async send(chatId, content, options) {
      sent.push({ chatId, content, options });
      return { messageId: `sent-${sent.length}` };
    },
    async stream() {},
    async addReaction() {
      return 'reaction-1';
    },
    async removeReaction() {},
  };
  return channel;
}

/** 提取渠道消息中的可搜索文本。 */
function contentText(content: unknown): string {
  return typeof content === 'string' ? content : JSON.stringify(content);
}

/** 等待异步桥接器状态满足断言。 */
async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for asynchronous bridge state');
}

/** 等待测试 harness 的持久化写入全部完成。 */
async function flushStores(harness: Harness): Promise<void> {
  await Promise.all([
    harness.sessions.flush(),
    harness.catalog.flush(),
    harness.workspaces.flush(),
    harness.projectStore.flush(),
  ]);
}

/** 创建一个跨 app-server 进程共享状态的 Node 测试服务器。 */
async function createFakeCodexServer(options: {
  exitTurnNumber?: number;
  failThreadStartNumber?: number;
}): Promise<FakeCodexServer> {
  const root = await mkdtemp(join(tmpdir(), 'bridge-codex-process-state-'));
  const workspace = join(root, 'project');
  const profileDir = join(root, 'profile');
  const statePath = join(root, 'state.json');
  const scriptPath = join(workspace, 'app-server');
  await Promise.all([mkdir(workspace, { recursive: true }), mkdir(profileDir, { recursive: true })]);
  const initialState: FakeCodexState = { requests: [], threadStarts: 0, turnStarts: 0 };
  await writeFile(statePath, `${JSON.stringify(initialState)}\n`, 'utf8');
  await writeFile(scriptPath, buildFakeServerScript(statePath, options), 'utf8');
  return {
    root,
    workspace,
    profileDir,
    binary: process.execPath,
    statePath,
    readState: async () => JSON.parse(await readFile(statePath, 'utf8')) as FakeCodexState,
    cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }),
  };
}

/** 生成跨进程共享状态的 JSON-RPC app-server 脚本。 */
function buildFakeServerScript(
  statePath: string,
  options: { exitTurnNumber?: number; failThreadStartNumber?: number },
): string {
  return [
    'import { readFileSync, writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    `const statePath = ${JSON.stringify(statePath)};`,
    `const options = ${JSON.stringify(options)};`,
    'let state = JSON.parse(readFileSync(statePath, "utf8"));',
    'function reload() { state = JSON.parse(readFileSync(statePath, "utf8")); }',
    'function persist() { writeFileSync(statePath, JSON.stringify(state) + "\\n"); }',
    'function send(message) { process.stdout.write(JSON.stringify(message) + "\\n"); }',
    'function record(request) { reload(); state.requests.push({ method: request.method, params: request.params }); persist(); }',
    'function respond(request, result) { send({ id: request.id, result }); }',
    'function fail(request, message) { send({ id: request.id, error: { code: -32000, message } }); }',
    'function sendNormalTurn(threadId, turnNumber) {',
    '  const text = turnNumber === 1 ? "before clear" : "after clear";',
    '  send({ method: "item/agentMessage/delta", params: { itemId: "message-" + turnNumber, delta: text } });',
    '  send({ method: "item/completed", params: { item: { id: "message-" + turnNumber, type: "agentMessage", text } } });',
    '  send({ method: "turn/completed", params: { threadId, turn: { id: "turn-" + turnNumber, status: "completed" } } });',
    '}',
    'const readline = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'readline.on("line", (line) => {',
    '  if (!line.trim()) return;',
    '  const request = JSON.parse(line);',
    '  record(request);',
    '  if (request.id === undefined) return;',
    '  if (request.method === "initialize") { respond(request, { userAgent: "fake-codex" }); return; }',
    '  if (request.method === "thread/start") {',
    '    reload(); state.threadStarts += 1; persist();',
    '    if (options.failThreadStartNumber === state.threadStarts) { fail(request, "simulated clear thread failure"); return; }',
    '    respond(request, { thread: { id: "thread-" + state.threadStarts } }); return;',
    '  }',
    '  if (request.method === "thread/resume") {',
    '    const params = request.params || {}; respond(request, { thread: { id: String(params.threadId || "thread-resumed") } }); return;',
    '  }',
    '  if (request.method === "turn/start") {',
    '    reload(); state.turnStarts += 1; const turnNumber = state.turnStarts; persist();',
    '    const params = request.params || {}; const threadId = String(params.threadId || "thread-unknown");',
    '    respond(request, { turn: { id: "turn-" + turnNumber } });',
    '    if (options.exitTurnNumber === turnNumber) { process.stderr.write("simulated crash\\n"); setTimeout(() => process.exit(42), 0); return; }',
    '    setTimeout(() => sendNormalTurn(threadId, turnNumber), 0); return;',
    '  }',
    '  if (request.method === "turn/interrupt") { respond(request, {}); return; }',
    '  fail(request, "unknown fake method: " + request.method);',
    '});',
    'process.on("SIGTERM", () => process.exit(0));',
  ].join('\n');
}
