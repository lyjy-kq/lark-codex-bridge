/**
 * 本文件验证项目注册表的路径白名单、scope 绑定、角色 thread 和重启持久化。
 * 测试使用临时目录，确保项目状态不会写入用户真实 profile。
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectStore, ProjectStoreError } from '../../../src/project/store';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('ProjectStore', () => {
  it('registers real paths, binds scopes, and restores role threads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-project-store-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const projectPath = join(root, 'demo');
    await mkdir(projectPath, { recursive: true });
    const file = join(root, 'projects.json');
    const store = new ProjectStore(file, { allowedRoots: [root] });

    const project = await store.addProject('demo', projectPath);
    const route = store.bindScope('chat-a', 'demo', 'planner');
    store.setRoleThread(project.id, 'planner', 'thread-plan');
    store.setRoleModel(project.id, 'planner', 'gpt-live');
    expect(store.setRoleSummary(project.id, 'planner', '规划运行已完成')).toBe(true);
    store.setRoleThread(project.id, 'planner', 'thread-plan');
    await store.flush();

    const restored = new ProjectStore(file, { allowedRoots: [root] });
    await restored.load();
    const resolved = await restored.resolveScope('chat-a:topic-1');

    expect(route.project.cwdRealpath).toBe(project.cwdRealpath);
    expect(resolved).toMatchObject({
      ok: true,
      route: {
        project: { id: project.id, name: 'demo' },
        role: 'planner',
        threadId: 'thread-plan',
        threadModel: 'gpt-live',
        lastSummary: '规划运行已完成',
      },
    });
  });

  it('clears a role summary when a new thread replaces the old one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-project-store-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const projectPath = join(root, 'demo');
    await mkdir(projectPath, { recursive: true });
    const store = new ProjectStore(join(root, 'projects.json'), { allowedRoots: [root] });
    const project = await store.addProject('demo', projectPath);

    store.setRoleThread(project.id, 'implementer', 'thread-old');
    expect(store.setRoleSummary(project.id, 'implementer', '旧线程失败')).toBe(true);
    store.setRoleThread(project.id, 'implementer', 'thread-new');

    expect(store.roleThread(project.id, 'implementer')).toMatchObject({ threadId: 'thread-new' });
    expect(store.roleThread(project.id, 'implementer')?.lastSummary).toBeUndefined();
    await store.flush();
  });

  it('rejects paths outside configured roots and duplicate project names', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-project-store-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const allowed = join(root, 'allowed');
    const outside = join(root, 'outside');
    await mkdir(allowed, { recursive: true });
    await mkdir(outside, { recursive: true });
    const store = new ProjectStore(join(root, 'projects.json'), { allowedRoots: [allowed] });

    await expect(store.addProject('outside', outside)).rejects.toMatchObject({
      code: 'path-not-allowlisted',
    });
    await store.addProject('same', allowed);
    await expect(store.addProject('same', join(allowed, '..', 'allowed'))).rejects.toMatchObject({
      code: 'duplicate-name',
    });
    await store.flush();
  });

  it('persists the implementer write permission independently from project enabled state', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-project-store-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const projectPath = join(root, 'demo');
    await mkdir(projectPath, { recursive: true });
    const file = join(root, 'projects.json');
    const store = new ProjectStore(file, { allowedRoots: [root] });

    const project = await store.addProject('demo', projectPath);
    expect(store.setImplementerWrite('demo', false)).toMatchObject({
      id: project.id,
      enabled: true,
      implementerWrite: false,
    });
    await store.flush();

    const restored = new ProjectStore(file, { allowedRoots: [root] });
    await restored.load();
    expect(restored.findProject('demo')).toMatchObject({
      enabled: true,
      implementerWrite: false,
    });
  });

  it('keeps a topic binding on the parent group while allowing an explicit topic override', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-project-store-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const projectA = join(root, 'a');
    const projectB = join(root, 'b');
    await mkdir(projectA, { recursive: true });
    await mkdir(projectB, { recursive: true });
    const store = new ProjectStore(join(root, 'projects.json'), { allowedRoots: [root] });
    await store.addProject('a', projectA);
    await store.addProject('b', projectB);
    store.bindScope('chat-a', 'a');

    const inherited = await store.resolveScope('chat-a:topic-1');
    expect(inherited.ok && inherited.route?.project.name).toBe('a');
    store.bindScope('chat-a:topic-1', 'b', 'reviewer');
    const overridden = await store.resolveScope('chat-a:topic-1');
    expect(overridden.ok && overridden.route).toMatchObject({
      project: { name: 'b' },
      role: 'reviewer',
    });
    const inheritedAgain = await store.resolveScope('chat-a:topic-2');
    expect(inheritedAgain.ok && inheritedAgain.route?.project.name).toBe('a');
    await store.flush();
  });
});
