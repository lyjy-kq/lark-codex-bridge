/**
 * 本文件验证 Codex 原生命令通过真实 app-server JSON-RPC 连接工作。
 *
 * 测试覆盖模型、goal、clear、thread 归档以及桥接器重启后的 catalog 恢复，
 * 防止命令实现只修改内存状态而没有真正调用 Codex 或持久化状态。
 */

import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import { codexCapability } from '../../../src/agent/capability.js';
import { CodexAdapter } from '../../../src/agent/codex/adapter.js';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import { tryHandleCommand, type CommandContext, type Controls } from '../../../src/commands/index.js';
import { createDefaultProfileConfig, type ProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionCatalog, type SessionCatalogIdentity } from '../../../src/session/catalog.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import {
  createFakeCodexCommandServer,
  type FakeCodexCommandServer,
  type FakeCodexCommandServerOptions,
} from '../../helpers/fake-codex-command-server.js';
import { createFakeAgent } from '../../helpers/fake-agent.js';
import { createFakeChannel, type FakeChannel } from '../../helpers/fake-channel.js';

/** 描述原生命令测试使用的桥接器状态。 */
interface NativeCommandHarness {
  /** app-server 测试替身。 */
  server: FakeCodexCommandServer;
  /** 飞书消息测试通道。 */
  channel: FakeChannel;
  /** 当前 scope 的旧式会话存储。 */
  sessions: SessionStore;
  /** 当前 scope 的 Codex thread 目录。 */
  catalog: SessionCatalog;
  /** 当前 scope 的工作目录存储。 */
  workspaces: WorkspaceStore;
  /** 命令运行时配置。 */
  controls: Controls;
  /** 当前 scope 的 catalog 身份。 */
  identity: SessionCatalogIdentity;
  /** 执行一条飞书命令。 */
  run(content: string, catalog?: SessionCatalog): Promise<boolean>;
}

const cleanups: Array<() => Promise<void>> = [];

describe('Codex native commands', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it('calls app-server for model and goal commands and persists model overrides', async () => {
    const harness = await createHarness();

    await expect(harness.run('/model')).resolves.toBe(true);
    expect(lastCard(harness.channel)).toContain('当前模型');
    expect(lastCard(harness.channel)).toContain('当前推理强度');
    expect(lastCard(harness.channel)).toContain('medium');
    expect(lastCard(harness.channel)).toContain('"name":"model"');
    expect(lastCard(harness.channel)).toContain('"name":"reasoning_effort"');
    expect(lastCard(harness.channel)).toContain('"value":"gpt-live"');
    expect(lastCard(harness.channel)).toContain('"value":"high"');

    await expect(harness.run('/model gpt-live high')).resolves.toBe(true);
    expect(lastMarkdown(harness.channel)).toContain('设置已更新');
    expect(lastMarkdown(harness.channel)).toContain('high');
    await expect(harness.run('/goal 完成项目测试')).resolves.toBe(true);
    expect(lastMarkdown(harness.channel)).toContain('完成项目测试');

    const state = await harness.server.readState();
    const requests = state.requests;
    const resumeIndex = requests.findIndex(
      (request) =>
        request.method === 'thread/resume' &&
        request.params?.threadId === 'thread-existing',
    );
    const updateIndex = requests.findIndex(
      (request) =>
        request.method === 'thread/settings/update' &&
        request.params?.threadId === 'thread-existing',
    );
    expect(resumeIndex).toBeGreaterThanOrEqual(0);
    expect(updateIndex).toBeGreaterThan(resumeIndex);
    expect(state.modelUpdates).toContainEqual({
      threadId: 'thread-existing',
      model: 'gpt-live',
      effort: 'high',
    });
    expect(state.goal).toMatchObject({
      threadId: 'thread-existing',
      objective: '完成项目测试',
      status: 'active',
    });

    await harness.catalog.flush();
    const restored = new SessionCatalog(join(harness.server.profileDir, 'catalog.json'));
    await restored.load();
    expect(restored.activeFor(harness.identity)).toMatchObject({
      threadId: 'thread-existing',
      threadModel: 'gpt-live',
      threadReasoningEffort: 'high',
    });

    await expect(harness.run('/model effort low', restored)).resolves.toBe(true);
    expect(lastMarkdown(harness.channel)).toContain('low');
    expect(await harness.server.readState()).toMatchObject({
      modelUpdates: expect.arrayContaining([
        { threadId: 'thread-existing', effort: 'low' },
      ]),
    });

    await expect(harness.run('/model default', restored)).resolves.toBe(true);
    await expect(harness.run('/goal clear', restored)).resolves.toBe(true);
    expect(lastMarkdown(harness.channel)).toContain('清除');
    expect(await harness.server.readState()).toMatchObject({ goal: null });

    await restored.flush();
    const restoredAgain = new SessionCatalog(join(harness.server.profileDir, 'catalog.json'));
    await restoredAgain.load();
    expect(restoredAgain.activeFor(harness.identity)).toMatchObject({
      threadId: 'thread-existing',
      threadModel: null,
      threadReasoningEffort: 'low',
    });
  }, 15_000);

  /** 验证 `/model` 会替换 app-server 已无法恢复的 thread。 */
  it('creates a replacement thread when updating a missing Codex thread model', async () => {
    const harness = await createHarness({ unavailableThreadIds: ['thread-existing'] });

    await expect(harness.run('/model gpt-live high')).resolves.toBe(true);
    expect(lastMarkdown(harness.channel)).toContain('已创建新的 thread');

    const state = await harness.server.readState();
    const resumeIndex = state.requests.findIndex(
      (request) =>
        request.method === 'thread/resume' && request.params?.threadId === 'thread-existing',
    );
    const startIndex = state.requests.findIndex((request) => request.method === 'thread/start');
    const updateIndex = state.requests.findIndex(
      (request) =>
        request.method === 'thread/settings/update' &&
        request.params?.threadId === 'thread-clear-1',
    );
    expect(resumeIndex).toBeGreaterThanOrEqual(0);
    expect(startIndex).toBeGreaterThan(resumeIndex);
    expect(updateIndex).toBeGreaterThan(startIndex);
    expect(state.modelUpdates).toContainEqual({
      threadId: 'thread-clear-1',
      model: 'gpt-live',
      effort: 'high',
    });
    expect(harness.catalog.activeFor(harness.identity)).toMatchObject({
      threadId: 'thread-clear-1',
      threadModel: 'gpt-live',
      threadReasoningEffort: 'high',
    });
    expect(harness.catalog.entries()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ threadId: 'thread-existing', status: 'archived' }),
      ]),
    );
  }, 15_000);

  it('defers fresh thread creation after clear until the next task', async () => {
    const harness = await createHarness();

    await expect(harness.run('/clear')).resolves.toBe(true);
    expect(lastMarkdown(harness.channel)).toContain('清空');
    expect(await harness.server.readState()).toMatchObject({ threadStarts: 0 });
    expect(harness.sessions.getRaw('chat-1')).toMatchObject({
      nextThreadStartSource: 'clear',
    });

    await harness.catalog.flush();
    const restored = new SessionCatalog(join(harness.server.profileDir, 'catalog.json'));
    await restored.load();
    expect(restored.activeFor(harness.identity)).toBeUndefined();
    expect(restored.entries()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ threadId: 'thread-existing', status: 'archived' }),
      ]),
    );

    const sessions = new SessionStore(join(harness.server.profileDir, 'sessions.json'));
    await sessions.load();
    expect(sessions.getRaw('chat-1')).toMatchObject({
      nextThreadStartSource: 'clear',
    });
    await Promise.all([restored.flush(), sessions.flush()]);
  });

  it('exposes Codex native commands in the help card', async () => {
    const harness = await createHarness();

    await expect(harness.run('/help')).resolves.toBe(true);
    const help = JSON.stringify(harness.channel.sent.at(-1)?.content);
    expect(help).toContain('/clear');
    expect(help).toContain('/project');
    expect(help).toContain('/role planner');
  });

  /** `/file` 是 `/files` 的单数别名，避免用户自然输入落到 agent 提示词里。 */
  it('treats /file as an alias for the file browser', async () => {
    const harness = await createHarness();

    await expect(harness.run('/file')).resolves.toBe(true);
    expect(lastCard(harness.channel)).toContain('文件浏览器');
  });
});

/**
 * 创建一个使用真实 app-server 测试替身的命令上下文。
 *
 * @param serverOptions 测试替身需要模拟的可选 app-server 行为。
 * @returns 可执行原生命令的完整测试上下文。
 */
async function createHarness(
  serverOptions: FakeCodexCommandServerOptions = {},
): Promise<NativeCommandHarness> {
  const server = await createFakeCodexCommandServer(serverOptions);
  const channel = createFakeChannel();
  const sessions = new SessionStore(join(server.profileDir, 'sessions.json'));
  const catalog = new SessionCatalog(join(server.profileDir, 'catalog.json'));
  const workspaces = new WorkspaceStore(join(server.profileDir, 'workspaces.json'));
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'codex',
    accounts: {
      app: { id: 'cli-test', secret: 'secret', tenant: 'feishu' },
    },
    access: { admins: ['ou-user'] },
    codex: { binaryPath: server.binary },
  });
  profileConfig.workspaces.default = server.cwd;
  const controls = createControls(profileConfig, server.profileDir);
  const identity: SessionCatalogIdentity = {
    scopeId: 'chat-1',
    agentId: 'codex',
    cwdRealpath: server.cwd,
    policyFingerprint: 'native-command-test',
  };

  workspaces.setCwd('chat-1', server.cwd);
  catalog.upsertActive({ ...identity, threadId: 'thread-existing' });
  await Promise.all([workspaces.flush(), catalog.flush()]);

  const run = (content: string, activeCatalog = catalog): Promise<boolean> =>
    tryHandleCommand({
      channel: channel as unknown as CommandContext['channel'],
      msg: message(content),
      scope: 'chat-1',
      chatMode: 'p2p',
      sessions,
      sessionCatalog: activeCatalog,
      sessionCatalogIdentity: identity,
      workspaces,
      agent: new CodexAdapter({
        binary: server.binary,
        profileStateDir: server.profileDir,
        sandbox: profileConfig.sandbox.defaultMode,
      }),
      activeRuns: new ActiveRuns(),
      controls,
    });

  cleanups.push(async () => {
    await Promise.all([sessions.flush(), catalog.flush(), workspaces.flush()]);
    await server.cleanup();
  });

  return { server, channel, sessions, catalog, workspaces, controls, identity, run };
}

/** 构造命令测试所需的最小 profile 控制对象。 */
function createControls(profileConfig: ProfileConfig, profileDir: string): Controls {
  return {
    profile: 'codex-native-test',
    profileConfig,
    botOwnerId: 'ou-user',
    ownerRefreshState: 'ok',
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: join(profileDir, 'config.json'),
    cfg: profileConfig,
    processId: 'proc-native-test',
  };
}

/** 构造一条最小化的飞书消息。 */
function message(content: string): NormalizedMessage {
  return {
    messageId: `om-${content.replace(/\W+/g, '-').slice(0, 40)}`,
    chatId: 'chat-1',
    chatType: 'p2p',
    senderId: 'ou-user',
    senderName: 'User',
    content,
    resources: [],
    mentions: [],
    mentionedBot: false,
  } as unknown as NormalizedMessage;
}

/** 读取测试通道最后一条 markdown 回复。 */
function lastMarkdown(channel: FakeChannel): string {
  const content = channel.sent.at(-1)?.content as { markdown?: unknown } | undefined;
  expect(content?.markdown).toBeTypeOf('string');
  return content?.markdown as string;
}

/** 读取测试通道最后一张交互卡片，并序列化为便于断言的文本。 */
function lastCard(channel: FakeChannel): string {
  const content = channel.sent.at(-1)?.content as { card?: unknown } | undefined;
  expect(content?.card).toBeDefined();
  return JSON.stringify(content?.card);
}
