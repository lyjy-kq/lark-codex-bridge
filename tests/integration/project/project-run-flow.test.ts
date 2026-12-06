/**
 * 本文件验证项目路由进入 Codex run-flow 后的目录、角色 thread、模型和
 * 权限指纹隔离，避免普通 scope 的旧 workspace/session 被错误复用。
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { codexCapability } from '../../../src/agent/capability';
import { startRunFlow, recordRunSessionEvent } from '../../../src/bot/run-flow';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { ProjectStore } from '../../../src/project/store';
import { RunExecutor } from '../../../src/runtime/run-executor';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ProcessPool } from '../../../src/bot/process-pool';
import { SessionCatalog } from '../../../src/session/catalog';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { FakeAgentAdapter } from '../../helpers/fake-agent';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('project run flow', () => {
  it('uses the project path and role thread instead of the scope workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-project-flow-'));
    const projectPath = join(root, 'project');
    const otherPath = join(root, 'other');
    await mkdir(projectPath, { recursive: true });
    await mkdir(otherPath, { recursive: true });

    const projectStore = new ProjectStore(join(root, 'projects.json'), { allowedRoots: [root] });
    const project = await projectStore.addProject('demo', projectPath);
    const route = projectStore.bindScope('chat-a', 'demo', 'planner');
    projectStore.setRoleThread(project.id, 'planner', 'planner-thread');
    projectStore.setRoleModel(project.id, 'planner', 'server-model-id');
    projectStore.setRoleReasoningEffort(project.id, 'planner', 'high');

    const profileConfig = createDefaultProfileConfig({
      agentKind: 'codex',
      accounts: {
        app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' },
      },
      codex: { binaryPath: 'codex' },
    });
    const agent = new FakeAgentAdapter({
      id: 'codex',
      displayName: 'Codex',
      events: [[{ type: 'done', terminationReason: 'normal' }]],
    });
    const sessions = new SessionStore(join(root, 'sessions.json'));
    const catalog = new SessionCatalog(join(root, 'catalog.json'));
    const workspaces = new WorkspaceStore(join(root, 'workspaces.json'));
    workspaces.setCwd('chat-a', otherPath);
    const executor = new RunExecutor({
      agent,
      pool: new ProcessPool(() => 2),
      activeRuns: new ActiveRuns(),
      createRunId: () => 'run-project',
      now: () => 1000,
    });

    const result = await startRunFlow({
      scopeId: 'chat-a',
      scope: { source: 'im', chatId: 'chat-a', actorId: 'user-a' },
      prompt: 'plan this project',
      attachments: [],
      access: { ok: true, reason: 'allowed-user' },
      capability: codexCapability(profileConfig),
      profileConfig,
      sessions,
      sessionCatalog: catalog,
      workspaces,
      executor,
      projectRoute: {
        ...route,
        threadId: 'planner-thread',
        threadModel: 'server-model-id',
        threadReasoningEffort: 'high',
      },
      projectStore,
      now: 1000,
    });

    expect(result).toMatchObject({
      ok: true,
      cwdRealpath: projectPath,
      resumeFrom: 'planner-thread',
    });
    expect(agent.runOptions[0]).toMatchObject({
      cwd: projectPath,
      threadId: 'planner-thread',
      model: 'server-model-id',
      reasoningEffort: 'high',
    });
    if (!result.ok) throw new Error('expected project run');
    expect(result.policy).toMatchObject({
      accessMode: 'read-only',
      sandbox: 'read-only',
    });
    await collect(result.execution.subscribe());
    recordRunSessionEvent({
      scopeId: 'chat-a',
      sessions,
      sessionCatalog: catalog,
      capability: codexCapability(profileConfig),
      policy: result.policy,
      event: { type: 'system', threadId: 'planner-thread' },
       projectRoute: {
         ...route,
         threadId: 'planner-thread',
         threadModel: 'server-model-id',
         threadReasoningEffort: 'high',
       },
      projectStore,
    });
    expect(projectStore.roleThread(project.id, 'planner')).toMatchObject({
      threadId: 'planner-thread',
      model: 'server-model-id',
      reasoningEffort: 'high',
    });

    cleanups.push(async () => {
      await Promise.all([
        sessions.flush(),
        catalog.flush(),
        workspaces.flush(),
        projectStore.flush(),
      ]);
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    });
  });

  /** 新项目还没有角色 thread 时，应继承上一次 /model 的选择。 */
  it('inherits the last model selection for a fresh project thread', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-project-model-'));
    const projectPath = join(root, 'project');
    await mkdir(projectPath, { recursive: true });

    const projectStore = new ProjectStore(join(root, 'projects.json'), { allowedRoots: [root] });
    await projectStore.addProject('demo', projectPath);
    const route = projectStore.bindScope('chat-new', 'demo', 'implementer');

    const profileConfig = createDefaultProfileConfig({
      agentKind: 'codex',
      accounts: {
        app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' },
      },
      codex: { binaryPath: 'codex' },
    });
    const agent = new FakeAgentAdapter({
      id: 'codex',
      displayName: 'Codex',
      events: [[{ type: 'done', terminationReason: 'normal' }]],
    });
    const catalog = new SessionCatalog(join(root, 'catalog.json'));
    catalog.setLastModelSelection({ model: 'gpt-live', reasoningEffort: 'high' });
    const sessions = new SessionStore(join(root, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(root, 'workspaces.json'));
    const executor = new RunExecutor({
      agent,
      pool: new ProcessPool(() => 2),
      activeRuns: new ActiveRuns(),
      createRunId: () => 'run-project-model',
      now: () => 1000,
    });

    const result = await startRunFlow({
      scopeId: 'chat-new',
      scope: { source: 'im', chatId: 'chat-new', actorId: 'user-a' },
      prompt: 'start a new project',
      attachments: [],
      access: { ok: true, reason: 'allowed-user' },
      capability: codexCapability(profileConfig),
      profileConfig,
      sessions,
      sessionCatalog: catalog,
      workspaces,
      executor,
      projectRoute: route,
      projectStore,
      now: 1000,
    });

    expect(result).toMatchObject({
      ok: true,
      cwdRealpath: projectPath,
      model: 'gpt-live',
      reasoningEffort: 'high',
    });
    expect(agent.runOptions[0]).toMatchObject({
      model: 'gpt-live',
      reasoningEffort: 'high',
    });
    if (!result.ok) throw new Error('expected project run');
    recordRunSessionEvent({
      scopeId: 'chat-new',
      sessions,
      sessionCatalog: catalog,
      capability: codexCapability(profileConfig),
      policy: result.policy,
      event: { type: 'system', threadId: 'thread-new' },
      projectRoute: route,
      projectStore,
      ...(result.model !== undefined ? { model: result.model } : {}),
      ...(result.reasoningEffort !== undefined
        ? { reasoningEffort: result.reasoningEffort }
        : {}),
    });
    expect(projectStore.roleThread(projectStore.findProject('demo')!.id, 'implementer')).toMatchObject({
      threadId: 'thread-new',
      model: 'gpt-live',
      reasoningEffort: 'high',
    });

    cleanups.push(async () => {
      await Promise.all([sessions.flush(), catalog.flush(), workspaces.flush(), projectStore.flush()]);
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    });
  });
});

/** 消费 fake agent 事件直到运行结束。 */
async function collect(events: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of events) {
    /* 测试只关注路由，不需要断言渲染事件。 */
  }
}
