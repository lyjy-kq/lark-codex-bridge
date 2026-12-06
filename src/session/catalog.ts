/**
 * 本文件负责持久化不同聊天 scope 的 Claude session 与 Codex thread。
 *
 * 目录键同时绑定聊天、代理、工作目录和策略指纹，避免恢复错误的上下文；
 * Codex thread 还可以保存可空的模型和推理强度覆盖值，用于区分“未设置覆盖”和“明确恢复默认”。
 */

import { randomUUID } from 'node:crypto';
import { open, readFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { paths } from '../config/paths';
import { log } from '../core/logger';
import type { AgentCapabilityId } from '../agent/capability';

export type CatalogAgentId = AgentCapabilityId;
export type SessionCatalogStatus = 'active' | 'archived';

export interface SessionCatalogIdentity {
  scopeId: string;
  agentId: CatalogAgentId;
  cwdRealpath: string;
  policyFingerprint: string;
}

export interface SessionCatalogEntry extends SessionCatalogIdentity {
  /** 目录项的稳定键。 */
  key: string;
  /** 目录项当前是否可恢复。 */
  status: SessionCatalogStatus;
  /** 最近一次目录项变更时间。 */
  updatedAt: number;
  /** Claude 原生 session ID。 */
  sessionId?: string;
  /** Codex 原生 thread ID。 */
  threadId?: string;
  /** Codex thread 的模型覆盖；null 表示明确使用 Codex 默认模型。 */
  threadModel?: string | null;
  /** Codex thread 的推理强度覆盖；null 表示明确使用当前模型默认强度。 */
  threadReasoningEffort?: string | null;
  /** 最近一次运行摘要。 */
  lastSummary?: string;
}

/**
 * 用户设置的全局默认模型。
 *
 * 该设置不绑定某个 thread；目录没有自己的默认值时，会回落到这里。
 * `null` 表示用户明确选择代理默认值。
 */
export interface LastModelSelection {
  /** 最近选择的模型；null 表示显式选择 Codex 默认模型。 */
  model: string | null;
  /** 最近选择的推理强度；null 表示跟随所选模型的默认强度。 */
  reasoningEffort: string | null;
}

/**
 * 目录级默认模型。
 *
 * - 具体模型：该目录下新 thread 默认使用这份设置
 * - `{ followGlobal: true }`：该目录跟随全局默认
 */
export type DirectoryModelDefault = LastModelSelection | { followGlobal: true };

/** 磁盘上记录最近模型选择时附带的更新时间。 */
interface StoredLastModelSelection extends LastModelSelection {
  updatedAt: number;
}

/** 磁盘上的目录默认模型记录。 */
interface StoredDirectoryModelDefault {
  followGlobal?: true;
  model?: string | null;
  reasoningEffort?: string | null;
  updatedAt: number;
}

/** catalog 文件格式；旧版本直接保存为 SessionCatalogEntry 数组。 */
interface SessionCatalogFile {
  version: 1;
  entries: SessionCatalogEntry[];
  lastModelSelection?: StoredLastModelSelection;
  directoryModelDefaults?: Record<string, StoredDirectoryModelDefault>;
}

export interface UpsertSessionCatalogInput extends SessionCatalogIdentity {
  /** 可选的目录更新时间。 */
  now?: number;
  /** Claude session ID。 */
  sessionId?: string;
  /** Codex thread ID。 */
  threadId?: string;
  /** Codex thread 模型覆盖；传 null 清除覆盖。 */
  threadModel?: string | null;
  /** Codex thread 推理强度覆盖；传 null 清除覆盖。 */
  threadReasoningEffort?: string | null;
  /** 最近一次运行摘要。 */
  lastSummary?: string;
}

export interface ArchiveSessionCatalogInput extends SessionCatalogIdentity {
  now?: number;
}

export interface SessionCatalogGcOptions {
  now?: number;
  maxArchivedAgeMs?: number;
  maxEntriesPerScope?: number;
  maxEntriesPerProfile?: number;
}

const DEFAULT_MAX_ARCHIVED_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES_PER_SCOPE = 20;
const DEFAULT_MAX_ENTRIES_PER_PROFILE = 1000;
const KEY_SEPARATOR = '\x1f';

export function sessionCatalogKey(input: SessionCatalogIdentity): string {
  return [
    input.scopeId,
    input.agentId,
    input.cwdRealpath,
    input.policyFingerprint,
  ].join(KEY_SEPARATOR);
}

export class SessionCatalog {
  private data = new Map<string, SessionCatalogEntry>();
  /** 全 profile 共享的全局默认模型。 */
  private lastModelSelection?: StoredLastModelSelection;
  /** 按目录 realpath 保存的默认模型。 */
  private directoryModelDefaults = new Map<string, StoredDirectoryModelDefault>();
  private saving: Promise<void> = Promise.resolve();
  private readonly path: string;

  constructor(path = `${paths.sessionsFile}.catalog.json`) {
    this.path = path;
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as unknown;
      const file = normalizeCatalogFile(raw);
      this.data.clear();
      for (const item of file.entries) {
        const entry = normalizeEntry(item);
        if (!entry) continue;
        this.data.set(entry.key, entry);
      }
      this.lastModelSelection = normalizeLastModelSelection(file.lastModelSelection);
      this.directoryModelDefaults = normalizeDirectoryModelDefaults(
        file.directoryModelDefaults,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      log.fail('session-catalog', err, { step: 'load' });
      this.data.clear();
      this.lastModelSelection = undefined;
      this.directoryModelDefaults.clear();
    }
  }

  activeFor(input: SessionCatalogIdentity): SessionCatalogEntry | undefined {
    const entry = this.data.get(sessionCatalogKey(input));
    if (!entry || entry.status !== 'active') return undefined;
    if (!matchesIdentity(entry, input)) return undefined;
    if (!isValidAgentEntry(entry)) {
      log.warn('session-catalog', 'damaged-entry', {
        key: entry.key,
        agentId: entry.agentId,
      });
      return undefined;
    }
    return { ...entry };
  }

  upsertActive(input: UpsertSessionCatalogInput): SessionCatalogEntry {
    assertAgentIdentity(input);
    const key = sessionCatalogKey(input);
    const previous = this.data.get(key);
    const sameAgentSession =
      input.agentId === 'claude'
        ? previous?.agentId === 'claude' && previous.sessionId === input.sessionId
        : previous?.agentId === 'codex' && previous.threadId === input.threadId;
    const sameCodexThread =
      input.agentId === 'codex' && previous?.threadId === input.threadId;
    const hasThreadModel = Object.prototype.hasOwnProperty.call(input, 'threadModel');
    const hasThreadReasoningEffort = Object.prototype.hasOwnProperty.call(input, 'threadReasoningEffort');
    const threadModel =
      input.agentId === 'codex' &&
      (hasThreadModel || sameCodexThread) &&
      (hasThreadModel ? input.threadModel !== undefined : previous?.threadModel !== undefined)
        ? hasThreadModel
          ? input.threadModel
          : previous?.threadModel
        : undefined;
    const threadReasoningEffort =
      input.agentId === 'codex' &&
      (hasThreadReasoningEffort || sameCodexThread) &&
      (hasThreadReasoningEffort
        ? input.threadReasoningEffort !== undefined
        : previous?.threadReasoningEffort !== undefined)
        ? hasThreadReasoningEffort
          ? input.threadReasoningEffort
          : previous?.threadReasoningEffort
        : undefined;
    const entry: SessionCatalogEntry = {
      key,
      scopeId: input.scopeId,
      agentId: input.agentId,
      cwdRealpath: input.cwdRealpath,
      policyFingerprint: input.policyFingerprint,
      status: 'active',
      updatedAt: input.now ?? Date.now(),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(threadModel !== undefined ? { threadModel } : {}),
      ...(threadReasoningEffort !== undefined ? { threadReasoningEffort } : {}),
      ...(input.lastSummary
        ? { lastSummary: input.lastSummary }
        : sameAgentSession && previous?.lastSummary
          ? { lastSummary: previous.lastSummary }
          : {}),
    };
    this.data.set(key, entry);
    this.schedulePersist();
    return { ...entry };
  }

  /**
   * 更新当前 Codex thread 的模型覆盖并持久化。
   *
   * `null` 表示用户显式选择默认模型；未找到 active thread 时返回 false，
   * 避免命令层误把一个不存在的 thread 当成已保存。
   */
  setThreadModel(input: SessionCatalogIdentity, threadModel: string | null): boolean {
    if (input.agentId !== 'codex') return false;
    const key = sessionCatalogKey(input);
    const entry = this.data.get(key);
    if (!entry || entry.status !== 'active' || entry.agentId !== 'codex') return false;
    this.data.set(key, {
      ...entry,
      threadModel,
      updatedAt: Date.now(),
    });
    this.schedulePersist();
    return true;
  }

  /** 更新当前 Codex thread 的推理强度覆盖并持久化。 */
  setThreadReasoningEffort(
    input: SessionCatalogIdentity,
    threadReasoningEffort: string | null,
  ): boolean {
    if (input.agentId !== 'codex') return false;
    const key = sessionCatalogKey(input);
    const entry = this.data.get(key);
    if (!entry || entry.status !== 'active' || entry.agentId !== 'codex') return false;
    this.data.set(key, {
      ...entry,
      threadReasoningEffort,
      updatedAt: Date.now(),
    });
    this.schedulePersist();
    return true;
  }

  /**
   * 读取用户最近一次通过 `/model` 选择的模型设置。
   *
   * 返回副本，避免调用方修改内部状态。
   */
  getLastModelSelection(): LastModelSelection | undefined {
    if (!this.lastModelSelection) return undefined;
    return {
      model: this.lastModelSelection.model,
      reasoningEffort: this.lastModelSelection.reasoningEffort,
    };
  }

  /**
   * 记住本次模型选择，供后续新 thread 继承。
   *
   * 只有真正切换过模型或推理强度时才调用；单纯查询 `/model` 不会改变
   * 这份偏好。
   */
  setLastModelSelection(selection: LastModelSelection): void {
    this.lastModelSelection = {
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      updatedAt: Date.now(),
    };
    this.schedulePersist();
  }

  /** 读取指定目录的默认模型。 */
  getDirectoryModelSelection(cwd: string): DirectoryModelDefault | undefined {
    const stored = this.directoryModelDefaults.get(cwd);
    if (!stored) return undefined;
    if (stored.followGlobal) return { followGlobal: true };
    return {
      model: stored.model ?? null,
      reasoningEffort: stored.reasoningEffort ?? null,
    };
  }

  /** 保存指定目录的默认模型；传 `{ followGlobal: true }` 表示跟随全局。 */
  setDirectoryModelSelection(cwd: string, selection: DirectoryModelDefault): void {
    this.directoryModelDefaults.set(
      cwd,
      'followGlobal' in selection
        ? { followGlobal: true, updatedAt: Date.now() }
        : {
            model: selection.model,
            reasoningEffort: selection.reasoningEffort,
            updatedAt: Date.now(),
          },
    );
    this.schedulePersist();
  }

  /** 删除指定目录的默认模型；删除后该目录回到跟随全局。 */
  clearDirectoryModelSelection(cwd: string): boolean {
    const removed = this.directoryModelDefaults.delete(cwd);
    if (removed) this.schedulePersist();
    return removed;
  }

  /**
   * 记录当前活动会话最近一次运行结果，供异常恢复和重启诊断使用。
   *
   * 只更新身份完全匹配的 active 项，避免失败运行创建错误的可恢复会话。
   */
  setLastSummary(input: SessionCatalogIdentity, summary: string): boolean {
    const key = sessionCatalogKey(input);
    const entry = this.data.get(key);
    if (!entry || entry.status !== 'active' || !matchesIdentity(entry, input)) return false;
    const normalized = summary.trim().slice(0, 1_000);
    this.data.set(key, {
      ...entry,
      ...(normalized ? { lastSummary: normalized } : {}),
      updatedAt: Date.now(),
    });
    this.schedulePersist();
    return true;
  }

  archiveActive(input: ArchiveSessionCatalogInput): boolean {
    const key = sessionCatalogKey(input);
    const entry = this.data.get(key);
    if (!entry || entry.status !== 'active') return false;
    const archivedKey = `${key}\x1earchived-${randomUUID()}`;
    this.data.delete(key);
    this.data.set(archivedKey, {
      ...entry,
      key: archivedKey,
      status: 'archived',
      updatedAt: input.now ?? Date.now(),
    });
    this.schedulePersist();
    return true;
  }

  entries(): SessionCatalogEntry[] {
    return [...this.data.values()].map((entry) => ({ ...entry }));
  }

  gc(options: SessionCatalogGcOptions = {}): void {
    const now = options.now ?? Date.now();
    const maxArchivedAgeMs = options.maxArchivedAgeMs ?? DEFAULT_MAX_ARCHIVED_AGE_MS;
    const maxEntriesPerScope = options.maxEntriesPerScope ?? DEFAULT_MAX_ENTRIES_PER_SCOPE;
    const maxEntriesPerProfile =
      options.maxEntriesPerProfile ?? DEFAULT_MAX_ENTRIES_PER_PROFILE;

    for (const [key, entry] of this.data.entries()) {
      if (entry.status === 'archived' && now - entry.updatedAt > maxArchivedAgeMs) {
        this.data.delete(key);
      }
    }

    for (const scopeId of new Set([...this.data.values()].map((entry) => entry.scopeId))) {
      const scoped = [...this.data.values()]
        .filter((entry) => entry.scopeId === scopeId)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      for (const entry of scoped.slice(maxEntriesPerScope)) {
        this.data.delete(entry.key);
      }
    }

    const all = [...this.data.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const entry of all.slice(maxEntriesPerProfile)) {
      this.data.delete(entry.key);
    }
    this.schedulePersist();
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  async replaceForTest(entries: SessionCatalogEntry[]): Promise<void> {
    await this.saving;
    this.data = new Map(entries.map((entry) => [entry.key, { ...entry }]));
    this.lastModelSelection = undefined;
    this.directoryModelDefaults.clear();
    await this.persist();
  }

  private schedulePersist(): void {
    this.saving = this.saving
      .then(() => this.persist())
      .catch((err: unknown) => {
        log.fail('session-catalog', err, { step: 'persist' });
      });
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    // 新版文件同时保存 entries 和最近模型选择；load() 仍兼容旧数组格式。
    const payload = `${JSON.stringify(
      toCatalogFile(this.entries(), this.lastModelSelection, this.directoryModelDefaults),
      null,
      2,
    )}\n`;
    const fh = await open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(payload, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, this.path);
    try {
      const dir = await open(dirname(this.path), 'r');
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } catch {
      // Directory fsync is not available on every platform.
    }
  }
}

/** 将内存状态转换成稳定的磁盘结构。 */
function toCatalogFile(
  entries: SessionCatalogEntry[],
  lastModelSelection: StoredLastModelSelection | undefined,
  directoryModelDefaults: Map<string, StoredDirectoryModelDefault>,
): SessionCatalogFile {
  return {
    version: 1,
    entries,
    ...(lastModelSelection ? { lastModelSelection } : {}),
    ...(directoryModelDefaults.size > 0
      ? { directoryModelDefaults: Object.fromEntries(directoryModelDefaults) }
      : {}),
  };
}

/**
 * 兼容旧版数组格式，并把任意输入收敛成可安全读取的 catalog 文件。
 */
function normalizeCatalogFile(input: unknown): {
  entries: unknown[];
  lastModelSelection?: unknown;
  directoryModelDefaults?: unknown;
} {
  if (Array.isArray(input)) return { entries: input };
  if (!input || typeof input !== 'object') return { entries: [] };
  const raw = input as Record<string, unknown>;
  return {
    entries: Array.isArray(raw.entries) ? raw.entries : [],
    ...(raw.lastModelSelection !== undefined
      ? { lastModelSelection: raw.lastModelSelection }
      : {}),
    ...(raw.directoryModelDefaults !== undefined
      ? { directoryModelDefaults: raw.directoryModelDefaults }
      : {}),
  };
}

/** 规范化目录默认模型映射，丢弃无法解释的记录。 */
function normalizeDirectoryModelDefaults(
  input: unknown,
): Map<string, StoredDirectoryModelDefault> {
  const out = new Map<string, StoredDirectoryModelDefault>();
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [cwd, value] of Object.entries(input as Record<string, unknown>)) {
    if (!cwd || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const raw = value as Record<string, unknown>;
    if (raw.followGlobal === true) {
      out.set(cwd, { followGlobal: true, updatedAt: Date.now() });
      continue;
    }
    const model = raw.model;
    const reasoningEffort = raw.reasoningEffort;
    if (model !== null && typeof model !== 'string') continue;
    if (reasoningEffort !== null && typeof reasoningEffort !== 'string') continue;
    out.set(cwd, {
      model,
      reasoningEffort,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    });
  }
  return out;
}

/** 规范化最近模型选择，拒绝无法解释的字段。 */
function normalizeLastModelSelection(input: unknown): StoredLastModelSelection | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as Record<string, unknown>;
  const model = raw.model;
  const reasoningEffort = raw.reasoningEffort;
  if (model !== null && typeof model !== 'string') return undefined;
  if (reasoningEffort !== null && typeof reasoningEffort !== 'string') return undefined;
  return {
    model,
    reasoningEffort,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
  };
}

function normalizeEntry(input: unknown): SessionCatalogEntry | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as Partial<SessionCatalogEntry>;
  if (
    typeof raw.key !== 'string' ||
    typeof raw.scopeId !== 'string' ||
    (raw.agentId !== 'claude' && raw.agentId !== 'codex') ||
    typeof raw.cwdRealpath !== 'string' ||
    typeof raw.policyFingerprint !== 'string' ||
    (raw.status !== 'active' && raw.status !== 'archived') ||
    typeof raw.updatedAt !== 'number'
  ) {
    return undefined;
  }
  return {
    key: raw.key,
    scopeId: raw.scopeId,
    agentId: raw.agentId,
    cwdRealpath: raw.cwdRealpath,
    policyFingerprint: raw.policyFingerprint,
    status: raw.status,
    updatedAt: raw.updatedAt,
    ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
    ...(typeof raw.threadId === 'string' ? { threadId: raw.threadId } : {}),
    ...(typeof raw.threadModel === 'string' || raw.threadModel === null
      ? { threadModel: raw.threadModel }
      : {}),
    ...(typeof raw.threadReasoningEffort === 'string' || raw.threadReasoningEffort === null
      ? { threadReasoningEffort: raw.threadReasoningEffort }
      : {}),
    ...(typeof raw.lastSummary === 'string' ? { lastSummary: raw.lastSummary } : {}),
  };
}

function matchesIdentity(entry: SessionCatalogEntry, input: SessionCatalogIdentity): boolean {
  return (
    entry.scopeId === input.scopeId &&
    entry.agentId === input.agentId &&
    entry.cwdRealpath === input.cwdRealpath &&
    entry.policyFingerprint === input.policyFingerprint &&
    entry.key === sessionCatalogKey(input)
  );
}

function isValidAgentEntry(entry: SessionCatalogEntry): boolean {
  if (entry.agentId === 'claude') return Boolean(entry.sessionId) && !entry.threadId;
  return Boolean(entry.threadId) && !entry.sessionId;
}

function assertAgentIdentity(input: UpsertSessionCatalogInput): void {
  if (input.agentId === 'claude') {
    if (!input.sessionId || input.threadId) {
      throw new Error('Claude catalog entries require sessionId and must not include threadId');
    }
    return;
  }
  if (!input.threadId || input.sessionId) {
    throw new Error('Codex catalog entries require threadId and must not include sessionId');
  }
}
