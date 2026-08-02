/**
 * 本文件验证项目管理命令与飞书群聊访问控制的集成行为。
 *
 * 重点确认 `/project open` 创建群后会同时持久化项目绑定和 allowedChats，
 * 避免新群虽然绑定了项目，却在下一条普通消息进入前被访问策略拦截。
 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import { tryHandleCommand, type CommandContext, type Controls } from '../../../src/commands/index.js';
import { createDefaultProfileConfig, type ProfileConfig } from '../../../src/config/profile-schema.js';
import { createRootConfig, loadRootConfig, saveRootConfig } from '../../../src/config/profile-store.js';
import { ProjectStore } from '../../../src/project/store.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { createFakeAgent } from '../../helpers/fake-agent.js';
import { createFakeChannel, type FakeChannel } from '../../helpers/fake-channel.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

/** 描述测试中扩展了 createChat 方法的假通道。 */
type ProjectCommandChannel = FakeChannel & {
  /** 模拟飞书创建群聊接口。 */
  createChat(options: {
    name: string;
    inviteUserIds?: string[];
    userIdType?: string;
  }): Promise<{ chatId: string }>;
};

/** 描述项目命令测试的临时资源。 */
interface ProjectCommandHarness {
  /** 临时 profile。 */
  tmp: TmpProfile;
  /** 扩展后的假通道。 */
  channel: ProjectCommandChannel;
  /** 项目注册表。 */
  projectStore: ProjectStore;
  /** 配置控制对象。 */
  controls: Controls;
  /** 配置文件路径。 */
  configPath: string;
  /** 执行项目命令。 */
  run(content: string): Promise<boolean>;
}

const cleanups: Array<() => Promise<void>> = [];

describe('project commands', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it('opens a project chat, binds it, and adds it to allowedChats', async () => {
    const harness = await createHarness();

    await expect(harness.run('/project open demo')).resolves.toBe(true);

    expect(harness.channel.createChat).toHaveBeenCalledWith({
      name: 'Agent · demo',
      inviteUserIds: ['ou-admin'],
      userIdType: 'open_id',
    });

    const root = await loadRootConfig(harness.configPath);
    expect(root?.profiles.codex?.access.allowedChats).toContain('oc-project-demo');

    await harness.projectStore.flush();
    const route = await harness.projectStore.resolveScope('oc-project-demo');
    expect(route).toMatchObject({
      ok: true,
      route: {
        project: { name: 'demo' },
        role: 'implementer',
      },
    });

    await expect(harness.run('/project write demo off')).resolves.toBe(true);
    expect(harness.channel.sent.at(-1)?.content).toMatchObject({
      markdown: expect.stringContaining('写权限已关闭'),
    });
    await harness.projectStore.flush();
    expect(await harness.projectStore.resolveScope('oc-project-demo')).toMatchObject({
      ok: true,
      route: { project: { name: 'demo', implementerWrite: false } },
    });

    expect(
      harness.channel.sent.some(
        (message) =>
          message.chatId === 'oc-project-demo' &&
          JSON.stringify(message.content).includes('当前群已绑定项目'),
      ),
    ).toBe(true);
  });

  it('registers a path and opens a same-named project chat in one command', async () => {
    const harness = await createHarness();
    const projectPath = join(harness.tmp.root, 'resume-private', '.vscode');
    await mkdir(projectPath, { recursive: true });

    await expect(
      harness.run(`/project open 面试模拟 ${projectPath}`),
    ).resolves.toBe(true);

    expect(harness.channel.createChat).toHaveBeenCalledWith({
      name: '面试模拟',
      inviteUserIds: ['ou-admin'],
      userIdType: 'open_id',
    });

    const root = await loadRootConfig(harness.configPath);
    expect(root?.profiles.codex?.access.allowedChats).toContain('oc-project-interview');

    await harness.projectStore.flush();
    const project = harness.projectStore.findProject('面试模拟');
    expect(project?.cwdRealpath).toBeTruthy();
    expect(await harness.projectStore.resolveScope('oc-project-interview')).toMatchObject({
      ok: true,
      route: {
        project: { name: '面试模拟' },
        role: 'implementer',
      },
    });
    expect(project?.cwdRealpath).toBe(projectPath);
  });
});

/** 创建项目命令测试所需的完整临时环境。 */
async function createHarness(): Promise<ProjectCommandHarness> {
  const tmp = await createTmpProfile('project-commands-');
  const projectPath = join(tmp.root, 'demo');
  await mkdir(projectPath, { recursive: true });
  const configPath = join(tmp.root, 'config.json');
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'codex',
    accounts: {
      app: { id: 'cli-project-test', secret: 'secret', tenant: 'feishu' },
    },
    access: { admins: ['ou-admin'] },
    codex: { binaryPath: 'codex' },
  });
  profileConfig.workspaces.default = tmp.workspace;
  await saveRootConfig(createRootConfig('codex', profileConfig), configPath);

  const baseChannel = createFakeChannel();
  const channel = Object.assign(baseChannel, {
    createChat: vi.fn(async (options: { name: string }) => ({
      chatId: options.name === '面试模拟' ? 'oc-project-interview' : 'oc-project-demo',
    })),
  }) as ProjectCommandChannel;
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const projectStore = new ProjectStore(join(tmp.profile, 'projects.json'), {
    allowedRoots: [projectPath],
  });
  const project = await projectStore.addProject('demo', projectPath);
  expect(project.cwdRealpath).toBeTruthy();

  const controls = {
    profile: 'codex',
    profileConfig,
    botOwnerId: 'ou-owner',
    ownerRefreshState: 'ok',
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath,
    cfg: profileConfig,
    processId: 'proc-project-test',
  } satisfies Controls;

  const run = (content: string): Promise<boolean> =>
    tryHandleCommand({
      channel: channel as unknown as CommandContext['channel'],
      msg: message(content),
      scope: 'control-chat',
      chatMode: 'p2p',
      sessions,
      workspaces,
      projectStore,
      agent: createFakeAgent(),
      activeRuns: new ActiveRuns(),
      controls,
    });

  cleanups.push(async () => {
    await Promise.all([
      sessions.flush(),
      workspaces.flush(),
      projectStore.flush(),
    ]);
    await tmp.cleanup();
  });

  return { tmp, channel, projectStore, controls, configPath, run };
}

/** 构造管理员发送的最小化私聊消息。 */
function message(content: string): NormalizedMessage {
  return {
    messageId: `om-${content.replace(/\W+/g, '-').slice(0, 40)}`,
    chatId: 'control-chat',
    chatType: 'p2p',
    senderId: 'ou-admin',
    senderName: 'Admin',
    content,
    resources: [],
    mentions: [],
    mentionedBot: false,
  } as unknown as NormalizedMessage;
}
