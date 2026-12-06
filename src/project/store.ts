/**
 * 本文件持久化项目注册表、聊天 scope 绑定和项目角色 thread。
 *
 * 项目目录在注册时经过 realpath 与高风险路径校验；运行时只接受注册表
 * 中的项目路径。所有绑定和角色状态都写入 profile 私有文件，桥接器重启
 * 后可以恢复群聊到项目、当前角色以及 planner/implementer/reviewer thread。
 */

import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, sep, join, parse, resolve } from 'node:path';
import { paths } from '../config/paths';
import { log } from '../core/logger';
import { resolveWorkingDirectory } from '../policy/workspace';
import { writeFileAtomic } from '../platform/atomic-write';
import {
  isProjectRole,
  type ProjectRecord,
  type ProjectRole,
  type ProjectRoleThread,
  type ProjectRoute,
  type ProjectRouteResolution,
} from './types';

/** 持久化聊天绑定的项目 ID 和当前角色。 */
export interface ProjectScopeBinding {
  /** 绑定所属的项目 ID。 */
  projectId: string;
  /** 该聊天 scope 当前使用的角色。 */
  role: ProjectRole;
  /** 最近一次绑定或角色变更时间。 */
  updatedAt: number;
}

/** 项目注册表构造参数。 */
export interface ProjectStoreOptions {
  /** 可选的额外本地路径白名单根目录。 */
  allowedRoots?: readonly string[];
}

/** 项目注册表磁盘格式。 */
interface ProjectData {
  /** 当前格式版本。 */
  version: 1;
  /** 已登记项目，键为稳定项目 ID。 */
  projects: Record<string, ProjectRecord>;
  /** 聊天 scope 到项目的绑定。 */
  bindings: Record<string, ProjectScopeBinding>;
  /** projectId 到角色 thread 状态的映射。 */
  roleThreads: Record<string, Partial<Record<ProjectRole, ProjectRoleThread>>>;
}

/** 项目注册失败时携带的用户可见错误。 */
export class ProjectStoreError extends Error {
  /** 错误对应的稳定代码。 */
  readonly code:
    | 'invalid-name'
    | 'invalid-path'
    | 'path-not-allowlisted'
    | 'duplicate-name'
    | 'duplicate-path'
    | 'project-not-found'
    | 'project-disabled'
    | 'role-not-supported'
    | 'unsafe-delete-path'
    | 'delete-failed';

  /** 创建一个项目注册错误。 */
  constructor(code: ProjectStoreError['code'], message: string) {
    super(message);
    this.name = 'ProjectStoreError';
    this.code = code;
  }
}

/** 管理项目路径、聊天绑定和角色 thread 的持久化存储。 */
export class ProjectStore {
  /** 当前内存中的项目数据。 */
  private data: ProjectData = emptyProjectData();
  /** 串行化磁盘写入，避免并发命令互相覆盖。 */
  private saving: Promise<void> = Promise.resolve();
  /** 注册表文件路径。 */
  private readonly path: string;
  /** 可选的额外路径白名单根目录。 */
  private readonly allowedRoots: readonly string[];

  /** 创建一个项目注册表。 */
  constructor(
    path: string = join(paths.profileDir, 'projects.json'),
    options: ProjectStoreOptions = {},
  ) {
    this.path = path;
    this.allowedRoots = options.allowedRoots ?? [];
  }

  /** 从磁盘读取项目、聊天绑定和角色 thread。 */
  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as unknown;
      this.data = normalizeProjectData(raw);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      log.fail('project', err, { step: 'load' });
      this.data = emptyProjectData();
    }
  }

  /** 返回所有已登记项目的副本，按名称稳定排序。 */
  listProjects(): ProjectRecord[] {
    return Object.values(this.data.projects)
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((project) => ({ ...project }));
  }

  /** 按项目 ID 或名称查找项目。 */
  findProject(identifier: string): ProjectRecord | undefined {
    const trimmed = identifier.trim();
    const byId = this.data.projects[trimmed];
    if (byId) return { ...byId };
    const normalized = trimmed.toLocaleLowerCase();
    const byName = Object.values(this.data.projects).find(
      (project) => project.name.toLocaleLowerCase() === normalized,
    );
    return byName ? { ...byName } : undefined;
  }

  /**
   * 注册一个项目并把其真实路径加入本地项目白名单。
   *
   * 调用者只能传入管理员明确提交的路径；普通消息不会进入此方法。
   */
  async addProject(
    name: string,
    requestedCwd: string,
    options: {
      /** 是否允许 implementer 角色写入项目目录。 */
      implementerWrite?: boolean;
      /** 是否允许管理员通过显式路径登记不在默认根目录下的项目。 */
      allowOutsideRoots?: boolean;
    } = {},
  ): Promise<ProjectRecord> {
    const normalizedName = normalizeProjectName(name);
    const existingName = this.findProject(normalizedName);
    if (existingName) {
      throw new ProjectStoreError(
        'duplicate-name',
        `项目名称已存在：${normalizedName}（已登记目录：${existingName.cwdRealpath}）`,
      );
    }

    const workspace = await resolveWorkingDirectory(requestedCwd);
    if (!workspace.ok) {
      throw new ProjectStoreError('invalid-path', workspace.userVisible);
    }
    if (!(await this.isPathAllowed(workspace.cwdRealpath)) && !options.allowOutsideRoots) {
      throw new ProjectStoreError(
        'path-not-allowlisted',
        `项目路径不在本地白名单内：${workspace.cwdRealpath}`,
      );
    }
    if (
      Object.values(this.data.projects).some(
        (project) => project.cwdRealpath === workspace.cwdRealpath,
      )
    ) {
      throw new ProjectStoreError('duplicate-path', `项目路径已登记：${workspace.cwdRealpath}`);
    }

    const now = Date.now();
    const project: ProjectRecord = {
      id: `project-${randomUUID()}`,
      name: normalizedName,
      cwdRealpath: workspace.cwdRealpath,
      enabled: true,
      implementerWrite: options.implementerWrite !== false,
      createdAt: now,
      updatedAt: now,
    };
    this.data.projects[project.id] = project;
    this.schedulePersist();
    return { ...project };
  }

  /**
   * 删除项目登记；可选递归删除项目目录内容。
   *
   * 这是不可恢复操作，调用方必须先完成显式确认。删除前会重新校验
   * realpath、白名单范围和受保护目录，避免误删 Home、系统目录或
   * 当前 bridge 工作目录的父目录。
   */
  async deleteProject(
    identifier: string,
    options: { deleteFiles?: boolean } = {},
  ): Promise<ProjectRecord> {
    const project = this.requireProject(identifier);

    if (options.deleteFiles) {
      const workspace = await resolveWorkingDirectory(project.cwdRealpath);
      if (!workspace.ok || workspace.cwdRealpath !== project.cwdRealpath) {
        throw new ProjectStoreError(
          'invalid-path',
          `项目路径已失效或换址，拒绝删除：${project.cwdRealpath}`,
        );
      }
      if (!(await this.isPathAllowed(workspace.cwdRealpath))) {
        throw new ProjectStoreError(
          'path-not-allowlisted',
          `项目路径不在本地白名单内，拒绝删除：${workspace.cwdRealpath}`,
        );
      }
      assertSafeDeleteTarget(workspace.cwdRealpath);
      try {
        await rm(workspace.cwdRealpath, { recursive: true, force: true });
      } catch (err) {
        throw new ProjectStoreError(
          'delete-failed',
          `删除项目目录失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    delete this.data.projects[project.id];
    for (const [scopeId, binding] of Object.entries(this.data.bindings)) {
      if (binding.projectId === project.id) delete this.data.bindings[scopeId];
    }
    delete this.data.roleThreads[project.id];
    this.schedulePersist();
    await this.flush();
    return { ...project };
  }

  /** 启用或停用项目；停用后已有聊天绑定也不能启动新任务。 */
  setEnabled(identifier: string, enabled: boolean): ProjectRecord {
    const project = this.requireProject(identifier);
    const updated: ProjectRecord = {
      ...project,
      enabled,
      updatedAt: Date.now(),
    };
    this.data.projects[updated.id] = updated;
    this.schedulePersist();
    return { ...updated };
  }

  /** 切换项目 implementer 的写权限；planner 和 reviewer 始终保持只读。 */
  setImplementerWrite(identifier: string, enabled: boolean): ProjectRecord {
    const project = this.requireProject(identifier);
    const updated: ProjectRecord = {
      ...project,
      implementerWrite: enabled,
      updatedAt: Date.now(),
    };
    this.data.projects[updated.id] = updated;
    this.schedulePersist();
    return { ...updated };
  }

  /** 将聊天 scope 绑定到一个已登记项目。 */
  bindScope(scopeId: string, identifier: string, role: ProjectRole = 'implementer'): ProjectRoute {
    if (!isProjectRole(role)) {
      throw new ProjectStoreError('role-not-supported', `不支持的项目角色：${role}`);
    }
    const project = this.requireProject(identifier);
    if (!project.enabled) {
      throw new ProjectStoreError('project-disabled', `项目已停用：${project.name}`);
    }
    const previous = this.bindingFor(scopeId);
    const binding: ProjectScopeBinding = {
      projectId: project.id,
      role:
        this.data.bindings[scopeId]?.projectId === project.id
          ? this.data.bindings[scopeId]!.role
          : role,
      updatedAt: Date.now(),
    };
    this.data.bindings[scopeId] = binding;
    this.schedulePersist();
    return this.routeFromBinding(project, binding);
  }

  /** 解除聊天 scope 的精确绑定；话题 scope 没有精确绑定时保留父群绑定。 */
  unbindScope(scopeId: string): boolean {
    if (!this.data.bindings[scopeId]) return false;
    delete this.data.bindings[scopeId];
    this.schedulePersist();
    return true;
  }

  /** 读取聊天 scope 的精确或父群项目绑定。 */
  bindingFor(scopeId: string): ProjectScopeBinding | undefined {
    const direct = this.data.bindings[scopeId];
    if (direct) return { ...direct };
    const separator = scopeId.indexOf(':');
    if (separator <= 0) return undefined;
    const parent = this.data.bindings[scopeId.slice(0, separator)];
    return parent ? { ...parent } : undefined;
  }

  /** 读取聊天 scope 当前绑定的项目，不校验磁盘路径。 */
  projectForScope(scopeId: string): ProjectRecord | undefined {
    const binding = this.bindingFor(scopeId);
    if (!binding) return undefined;
    const project = this.data.projects[binding.projectId];
    return project ? { ...project } : undefined;
  }

  /**
   * 解析聊天 scope 的完整项目路由，并重新校验登记路径仍然存在且未换址。
   */
  async resolveScope(scopeId: string): Promise<ProjectRouteResolution> {
    const binding = this.bindingFor(scopeId);
    if (!binding) return { ok: true };
    const project = this.data.projects[binding.projectId];
    if (!project) {
      return {
        ok: false,
        code: 'project-not-found',
        userVisible: '当前聊天绑定的项目已经不存在，请重新执行 `/project bind <name>`。',
      };
    }
    if (!project.enabled) {
      return {
        ok: false,
        code: 'project-disabled',
        userVisible: `项目「${project.name}」已停用，请联系管理员。`,
      };
    }
    const workspace = await resolveWorkingDirectory(project.cwdRealpath);
    if (!workspace.ok || workspace.cwdRealpath !== project.cwdRealpath) {
      return {
        ok: false,
        code: 'project-path-invalid',
        userVisible: `项目「${project.name}」的登记路径已失效，请管理员重新登记。`,
      };
    }
    return { ok: true, route: this.routeFromBinding(project, binding) };
  }

  /** 切换已绑定聊天 scope 的当前角色。 */
  setRole(scopeId: string, role: ProjectRole): ProjectRoute | undefined {
    if (!isProjectRole(role)) {
      throw new ProjectStoreError('role-not-supported', `不支持的项目角色：${role}`);
    }
    const binding = this.bindingFor(scopeId);
    if (!binding) return undefined;
    const project = this.data.projects[binding.projectId];
    if (!project) return undefined;
    const updatedBinding: ProjectScopeBinding = {
      ...binding,
      role,
      updatedAt: Date.now(),
    };
    this.data.bindings[scopeId] = updatedBinding;
    this.schedulePersist();
    return this.routeFromBinding(project, updatedBinding);
  }

  /** 读取项目和角色对应的 thread 状态。 */
  roleThread(projectId: string, role: ProjectRole): ProjectRoleThread | undefined {
    const thread = this.data.roleThreads[projectId]?.[role];
    return thread ? { ...thread } : undefined;
  }

  /** 保存项目角色的 Codex thread；切换到新 thread 时清除旧模型覆盖。 */
  setRoleThread(projectId: string, role: ProjectRole, threadId: string): void {
    const previous = this.roleThread(projectId, role);
    const next: ProjectRoleThread = {
      threadId,
      updatedAt: Date.now(),
      ...(previous?.threadId === threadId && previous.model !== undefined
        ? { model: previous.model }
        : {}),
      ...(previous?.threadId === threadId && previous.reasoningEffort !== undefined
        ? { reasoningEffort: previous.reasoningEffort }
        : {}),
      ...(previous?.threadId === threadId && previous.lastSummary
        ? { lastSummary: previous.lastSummary }
        : {}),
    };
    const projectThreads = this.data.roleThreads[projectId] ?? {};
    this.data.roleThreads[projectId] = { ...projectThreads, [role]: next };
    this.schedulePersist();
  }

  /** 保存项目角色 thread 的模型覆盖；没有 thread 时拒绝保存。 */
  setRoleModel(projectId: string, role: ProjectRole, model: string | null): boolean {
    const previous = this.roleThread(projectId, role);
    if (!previous) return false;
    this.data.roleThreads[projectId] = {
      ...(this.data.roleThreads[projectId] ?? {}),
      [role]: { ...previous, model, updatedAt: Date.now() },
    };
    this.schedulePersist();
    return true;
  }

  /** 保存项目角色 thread 的推理强度覆盖；没有 thread 时拒绝保存。 */
  setRoleReasoningEffort(
    projectId: string,
    role: ProjectRole,
    reasoningEffort: string | null,
  ): boolean {
    const previous = this.roleThread(projectId, role);
    if (!previous) return false;
    this.data.roleThreads[projectId] = {
      ...(this.data.roleThreads[projectId] ?? {}),
      [role]: { ...previous, reasoningEffort, updatedAt: Date.now() },
    };
    this.schedulePersist();
    return true;
  }

  /** 更新项目角色 thread 的最近一次运行摘要，不改变 thread 或模型状态。 */
  setRoleSummary(projectId: string, role: ProjectRole, summary: string): boolean {
    const previous = this.roleThread(projectId, role);
    if (!previous) return false;
    const normalized = summary.trim().slice(0, 1_000);
    this.data.roleThreads[projectId] = {
      ...(this.data.roleThreads[projectId] ?? {}),
      [role]: {
        ...previous,
        ...(normalized ? { lastSummary: normalized } : {}),
        updatedAt: Date.now(),
      },
    };
    this.schedulePersist();
    return true;
  }

  /** 等待所有项目状态写入完成。 */
  async flush(): Promise<void> {
    await this.saving;
  }

  /** 返回当前 route 对应的角色 thread 和模型状态。 */
  private routeFromBinding(project: ProjectRecord, binding: ProjectScopeBinding): ProjectRoute {
    const thread = this.roleThread(project.id, binding.role);
    return {
      project: { ...project },
      role: binding.role,
      ...(thread?.threadId ? { threadId: thread.threadId } : {}),
      ...(thread && Object.prototype.hasOwnProperty.call(thread, 'model')
        ? { threadModel: thread.model }
        : {}),
      ...(thread && Object.prototype.hasOwnProperty.call(thread, 'reasoningEffort')
        ? { threadReasoningEffort: thread.reasoningEffort }
        : {}),
      ...(thread?.lastSummary ? { lastSummary: thread.lastSummary } : {}),
    };
  }

  /** 查找必须存在的项目并转换为稳定错误。 */
  private requireProject(identifier: string): ProjectRecord {
    const project = this.findProject(identifier);
    if (!project) {
      throw new ProjectStoreError('project-not-found', `未找到已登记项目：${identifier}`);
    }
    return project;
  }

  /** 检查项目真实路径是否位于配置的额外白名单根目录内。 */
  private async isPathAllowed(target: string): Promise<boolean> {
    if (this.allowedRoots.length === 0) return false;
    for (const root of this.allowedRoots) {
      const workspace = await resolveWorkingDirectory(root);
      if (workspace.ok && isPathWithin(workspace.cwdRealpath, target)) return true;
    }
    return false;
  }

  /** 将当前数据串行写入私有 JSON 文件。 */
  private schedulePersist(): void {
    this.saving = this.saving
      .then(async () => {
        await writeFileAtomic(this.path, `${JSON.stringify(this.data, null, 2)}\n`, {
          mode: 0o600,
        });
      })
      .catch((err: unknown) => {
        log.fail('project', err, { step: 'persist' });
      });
  }
}

/** 创建空的项目注册表数据。 */
function emptyProjectData(): ProjectData {
  return { version: 1, projects: {}, bindings: {}, roleThreads: {} };
}

/** 规范化磁盘中的项目注册表，丢弃无法安全解释的记录。 */
function normalizeProjectData(input: unknown): ProjectData {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return emptyProjectData();
  const raw = input as Record<string, unknown>;
  const projects: Record<string, ProjectRecord> = {};
  const rawProjects = raw.projects;
  const projectValues = Array.isArray(rawProjects)
    ? rawProjects
    : rawProjects && typeof rawProjects === 'object'
      ? Object.values(rawProjects as Record<string, unknown>)
      : [];
  for (const value of projectValues) {
    const project = normalizeProject(value);
    if (project) projects[project.id] = project;
  }

  const bindings: Record<string, ProjectScopeBinding> = {};
  if (raw.bindings && typeof raw.bindings === 'object' && !Array.isArray(raw.bindings)) {
    for (const [scopeId, value] of Object.entries(raw.bindings as Record<string, unknown>)) {
      const binding = normalizeBinding(value);
      if (binding && scopeId) bindings[scopeId] = binding;
    }
  }

  const roleThreads: Record<string, Partial<Record<ProjectRole, ProjectRoleThread>>> = {};
  if (raw.roleThreads && typeof raw.roleThreads === 'object' && !Array.isArray(raw.roleThreads)) {
    for (const [projectId, value] of Object.entries(
      raw.roleThreads as Record<string, unknown>,
    )) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const normalized: Partial<Record<ProjectRole, ProjectRoleThread>> = {};
      for (const role of ['planner', 'implementer', 'reviewer'] as const) {
        const thread = normalizeRoleThread((value as Record<string, unknown>)[role]);
        if (thread) normalized[role] = thread;
      }
      if (Object.keys(normalized).length > 0) roleThreads[projectId] = normalized;
    }
  }
  return { version: 1, projects, bindings, roleThreads };
}

/** 规范化单个项目记录。 */
function normalizeProject(input: unknown): ProjectRecord | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as Partial<ProjectRecord>;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.name !== 'string' ||
    typeof raw.cwdRealpath !== 'string' ||
    typeof raw.enabled !== 'boolean'
  ) {
    return undefined;
  }
  const now = Date.now();
  return {
    id: raw.id,
    name: raw.name,
    cwdRealpath: raw.cwdRealpath,
    enabled: raw.enabled,
    implementerWrite: raw.implementerWrite !== false,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
  };
}

/** 规范化聊天 scope 绑定。 */
function normalizeBinding(input: unknown): ProjectScopeBinding | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as Partial<ProjectScopeBinding>;
  const role = raw.role;
  if (typeof raw.projectId !== 'string' || !role || !isProjectRole(role)) return undefined;
  return {
    projectId: raw.projectId,
    role,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
  };
}

/** 规范化项目角色 thread 状态。 */
function normalizeRoleThread(input: unknown): ProjectRoleThread | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as Partial<ProjectRoleThread>;
  if (typeof raw.threadId !== 'string' || !raw.threadId) return undefined;
  return {
    threadId: raw.threadId,
    ...(typeof raw.model === 'string' || raw.model === null ? { model: raw.model } : {}),
    ...(typeof raw.reasoningEffort === 'string' || raw.reasoningEffort === null
      ? { reasoningEffort: raw.reasoningEffort }
      : {}),
    ...(typeof raw.lastSummary === 'string' ? { lastSummary: raw.lastSummary.slice(0, 1_000) } : {}),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
  };
}

/** 规范化项目名称并阻止其被当作路径片段使用。 */
function normalizeProjectName(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.length > 80 ||
    /[\u0000-\u001f\s/\\:*?"<>|]/.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..'
  ) {
    throw new ProjectStoreError('invalid-name', '项目名称不能为空，且不能包含空白或路径特殊字符。');
  }
  return trimmed;
}

/** 判断目标路径是否位于根路径自身或其子目录内。 */
function isPathWithin(root: string, target: string): boolean {
  const value = relative(root, target);
  return value === '' || (value !== '..' && !value.startsWith(`..${sep}`) && !isAbsolute(value));
}

/** 删除项目目录前的最后一道安全闸：禁止覆盖 Home、系统目录和 bridge 自身。 */
function assertSafeDeleteTarget(realPath: string): void {
  const home = resolve(homedir());
  const protectedPaths = [
    home,
    resolve(dirname(home)),
    resolve(paths.rootDir),
    resolve(process.cwd()),
    ...(process.env.SystemRoot ? [resolve(process.env.SystemRoot)] : []),
    ...(process.env.ProgramFiles ? [resolve(process.env.ProgramFiles)] : []),
    ...(process.env['ProgramFiles(x86)'] ? [resolve(process.env['ProgramFiles(x86)'])] : []),
    ...(process.env.ProgramData ? [resolve(process.env.ProgramData)] : []),
  ];
  for (const protectedPath of protectedPaths) {
    if (isPathWithin(realPath, protectedPath)) {
      throw new ProjectStoreError(
        'unsafe-delete-path',
        `拒绝删除包含受保护目录的项目路径：${realPath}`,
      );
    }
  }
  const root = parse(realPath).root;
  const depth = relative(root, realPath).split(sep).filter(Boolean).length;
  if (depth < 3) {
    throw new ProjectStoreError(
      'unsafe-delete-path',
      `项目路径范围过大，拒绝删除：${realPath}`,
    );
  }
}

/** 取得话题 scope 对应的父群 scope。 */
function bindingScopeParent(scopeId: string): string {
  const separator = scopeId.indexOf(':');
  return separator > 0 ? scopeId.slice(0, separator) : scopeId;
}
