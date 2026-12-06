/**
 * 本文件负责执行一次消息到代理运行的会话流程。
 *
 * 流程统一完成工作目录解析、运行策略校验、Claude session 或 Codex thread
 * 选择，以及运行结束后的会话目录和项目角色状态持久化。
 */

import type { AgentCapability } from '../agent/capability';
import { resolveModelArg } from '../agent/models';
import type { AgentEvent } from '../agent/types';
import type { ProfileConfig } from '../config/profile-schema';
import type { AccessDecision } from '../policy/access';
import {
  evaluateRunPolicy,
  type AgentAttachment,
  type RunPolicyAllow,
  type RunPolicyReject,
  type ScopeContext,
} from '../policy/run-policy';
import {
  resolveWorkingDirectory,
  type WorkingDirectoryRejectReason,
  type WorkingDirectoryResolveResult,
} from '../policy/workspace';
import type { RunExecution, RunExecutor } from '../runtime/run-executor';
import { RunRejected, type RunRejectedCode } from '../runtime/errors';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import type { ProjectRoute } from '../project/types';
import type { ProjectStore } from '../project/store';
import { redactDiagnosticText } from '../core/logger';

export interface StartRunFlowInput {
  scopeId: string;
  scope: ScopeContext;
  prompt: string;
  attachments: AgentAttachment[];
  access: AccessDecision;
  capability: AgentCapability;
  profileConfig: ProfileConfig;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  executor: RunExecutor;
  /** 已解析的项目路由；存在时优先使用项目目录和角色 thread。 */
  projectRoute?: ProjectRoute;
  /** 保存项目角色 thread 的项目注册表。 */
  projectStore?: ProjectStore;
  now: number;
  stopGraceMs?: number;
  /** 新建 Codex thread 时使用的原生会话来源。 */
  threadStartSource?: 'startup' | 'clear';
  observability?: {
    profile: string;
    agent: string;
    source: string;
    stage: string;
  };
}

export type RunFlowRejectCode =
  | WorkingDirectoryRejectReason
  | RunPolicyReject['rejectReason']['code']
  | RunRejectedCode;

export type StartRunFlowResult =
  | {
      ok: true;
      execution: RunExecution;
      policy: RunPolicyAllow;
      cwdRealpath: string;
      resumeFrom?: string;
      /** 本次运行实际使用的模型；undefined 表示未显式指定。 */
      model?: string;
      /** 本次运行实际使用的推理强度；undefined 表示跟随模型默认。 */
      reasoningEffort?: string;
      /** 新 thread 是否应把本次 model/effort 固定到 catalog。 */
      inheritModelSelection?: boolean;
    }
  | {
      ok: false;
      rejectReason: {
        code: RunFlowRejectCode;
        userVisible: string;
      };
      workspace?: WorkingDirectoryResolveResult;
    };

export interface RecordRunSessionEventInput {
  scopeId: string;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  capability: AgentCapability;
  policy: RunPolicyAllow;
  event: AgentEvent;
  /** 项目路由；存在时将 thread 同步到项目角色状态。 */
  projectRoute?: ProjectRoute;
  /** 保存项目角色 thread 的项目注册表。 */
  projectStore?: ProjectStore;
  /** 新 thread 实际使用的模型；null 表示显式使用代理默认模型。 */
  model?: string | null;
  /** 新 thread 实际使用的推理强度；null 表示跟随模型默认。 */
  reasoningEffort?: string | null;
}

/** 描述一次运行结束后需要持久化的会话摘要。 */
export interface RecordRunSummaryInput {
  /** 当前聊天或评论的逻辑 scope。 */
  scopeId: string;
  /** 当前 profile 的旧式会话存储。 */
  sessions: SessionStore;
  /** 可选的 agent-aware 会话目录。 */
  sessionCatalog?: SessionCatalog;
  /** 本次运行使用的 capability。 */
  capability: AgentCapability;
  /** 本次运行通过的策略。 */
  policy: RunPolicyAllow;
  /** 运行结果摘要。 */
  summary: string;
  /** 项目路由；存在时同步项目角色状态。 */
  projectRoute?: ProjectRoute;
  /** 保存项目角色 thread 的项目注册表。 */
  projectStore?: ProjectStore;
}

/**
 * 根据消息上下文选择或创建代理会话，并提交一次代理运行。
 *
 * 参数：input 包含 scope、提示词、权限策略、会话存储和运行执行器。
 * 返回值：返回成功的运行句柄及策略，或返回可直接展示给用户的拒绝原因。
 */
export async function startRunFlow(input: StartRunFlowInput): Promise<StartRunFlowResult> {
  const requestedCwd =
    input.projectRoute?.project.cwdRealpath ??
    input.workspaces.cwdFor(input.scopeId) ??
    input.profileConfig.workspaces.default ??
    '';
  const workspace = await resolveWorkingDirectory(requestedCwd);
  if (!workspace.ok) {
    return {
      ok: false,
      rejectReason: {
        code: workspace.reason,
        userVisible: workspace.userVisible,
      },
      workspace,
    };
  }

  const policy = evaluateRunPolicy({
    scope: input.scope,
    attachments: input.attachments,
    prompt: input.prompt,
    requestedCwd,
    cwdRealpath: workspace.cwdRealpath,
    access: input.access,
    capability: input.capability,
    profileConfig: input.profileConfig,
    now: input.now,
    codexHome: input.profileConfig.codex?.codexHome,
    inheritCodexHome: input.profileConfig.codex?.inheritCodexHome,
    projectRole: input.projectRoute?.role,
    projectId: input.projectRoute?.project.id,
    projectImplementerWrite: input.projectRoute?.project.implementerWrite,
  });
  if (!policy.ok) {
    return {
      ok: false,
      rejectReason: policy.rejectReason,
      workspace,
    };
  }

  const threadStartSource =
    input.capability.agentId === 'codex'
      ? input.threadStartSource ?? input.sessions.peekThreadStartSource(input.scopeId)
      : undefined;
  const forceFreshThread = threadStartSource === 'clear';
  let resumeFrom: string | undefined;
  let sessionId: string | undefined;
  let threadId: string | undefined;
  let catalogEntry: ReturnType<SessionCatalog['activeFor']>;
  const projectRoleThread =
    input.projectRoute && input.projectStore
      ? input.projectStore.roleThread(input.projectRoute.project.id, input.projectRoute.role)
      : undefined;
  if (input.projectRoute && !forceFreshThread) {
    threadId = projectRoleThread?.threadId ?? input.projectRoute.threadId;
    resumeFrom = threadId;
  } else if (input.sessionCatalog && !forceFreshThread) {
    catalogEntry = input.sessionCatalog.activeFor({
      scopeId: input.scopeId,
      agentId: input.capability.agentId,
      cwdRealpath: workspace.cwdRealpath,
      policyFingerprint: policy.policyFingerprint,
    });
    if (catalogEntry?.agentId === 'claude') {
      sessionId = catalogEntry.sessionId;
      resumeFrom = sessionId;
    } else if (catalogEntry?.agentId === 'codex') {
      threadId = catalogEntry.threadId;
      resumeFrom = threadId;
    }
  }
  if (!resumeFrom && input.capability.agentId === 'claude') {
    resumeFrom = input.sessions.resumeFor(input.scopeId, workspace.cwdRealpath);
    sessionId = resumeFrom;
    const stale = input.sessions.getRaw(input.scopeId);
    if (!resumeFrom && stale?.cwd && stale.cwd !== workspace.cwdRealpath) {
      input.sessions.clear(input.scopeId);
    }
  }

  // Codex 的 clear 标记只表示“下一次运行创建新 thread”；此时必须让
  // 适配器在同一连接中创建 thread 并执行首个 turn，不能提前创建空 thread。
  if (forceFreshThread) {
    threadId = undefined;
    resumeFrom = undefined;
  }

  // 新 thread 的默认模型优先级：目录默认 > 全局默认 > profile 配置。
  // 目录默认设置为 followGlobal 时直接落到全局默认。
  const directoryDefault =
    input.capability.agentId === 'codex' && !threadId
      ? input.sessionCatalog?.getDirectoryModelSelection(workspace.cwdRealpath)
      : undefined;
  const concreteDirectoryDefault =
    directoryDefault && !('followGlobal' in directoryDefault)
      ? directoryDefault
      : undefined;
  const lastCodexSelection =
    input.capability.agentId === 'codex' && !threadId
      ? concreteDirectoryDefault ?? input.sessionCatalog?.getLastModelSelection()
      : undefined;

  const configuredModel =
    input.capability.agentId === 'codex' && catalogEntry?.agentId === 'codex'
      ? catalogEntry.threadModel !== undefined
        ? catalogEntry.threadModel ?? undefined
        : input.profileConfig.preferences.model
      : input.profileConfig.preferences.model;
  const projectModel =
    input.projectRoute &&
    !forceFreshThread &&
    projectRoleThread &&
    Object.prototype.hasOwnProperty.call(projectRoleThread, 'model')
      ? projectRoleThread.model ?? undefined
      : undefined;
  const model =
    input.projectRoute &&
    !forceFreshThread &&
    projectRoleThread &&
    Object.prototype.hasOwnProperty.call(projectRoleThread, 'model')
      ? projectModel
      : input.capability.agentId === 'codex' &&
    catalogEntry?.agentId === 'codex' &&
    catalogEntry.threadModel !== undefined
      ? catalogEntry.threadModel ?? undefined
      : lastCodexSelection
        ? lastCodexSelection.model ?? undefined
        : resolveModelArg(input.profileConfig.agentKind, configuredModel);
  const configuredReasoningEffort =
    input.capability.agentId === 'codex' &&
    catalogEntry?.agentId === 'codex' &&
    catalogEntry.threadReasoningEffort !== undefined
      ? catalogEntry.threadReasoningEffort ?? undefined
      : undefined;
  const projectReasoningEffort =
    input.projectRoute &&
    !forceFreshThread &&
    projectRoleThread &&
    Object.prototype.hasOwnProperty.call(projectRoleThread, 'reasoningEffort')
      ? projectRoleThread.reasoningEffort ?? undefined
      : undefined;
  const reasoningEffort =
    input.projectRoute && !forceFreshThread && projectRoleThread
      ? projectReasoningEffort
      : configuredReasoningEffort ?? lastCodexSelection?.reasoningEffort ?? undefined;

  let execution: RunExecution;
  try {
    execution = await input.executor.submit({
      scopeId: input.scopeId,
      ...(input.projectRoute ? { projectId: input.projectRoute.project.id } : {}),
      policy,
      sessionId,
      threadId,
      model,
      reasoningEffort,
      threadStartSource,
      images:
        input.capability.agentId === 'codex'
          ? policy.attachments
              .filter((attachment) => attachment.kind === 'image' && attachment.decision === 'accepted')
              .map((attachment) => attachment.path)
              .filter((path): path is string => Boolean(path))
          : undefined,
      stopGraceMs: input.stopGraceMs,
      observability: input.observability,
    });
  } catch (err) {
    if (err instanceof RunRejected) {
      return {
        ok: false,
        rejectReason: {
          code: err.code,
          userVisible:
            err.code === 'reconnect-in-progress'
              ? '当前 bot 正在重连，稍后会继续处理新消息。'
              : err.code === 'run-already-active'
                ? '当前会话已有运行在执行，请稍后再试或先停止当前运行。'
                : err.code === 'pool-full'
                  ? '当前运行队列已满，请稍后重试。'
              : '当前无法发起运行，请稍后重试。',
        },
        workspace,
      };
    }
    throw err;
  }

  return {
    ok: true,
    execution,
    policy,
    cwdRealpath: workspace.cwdRealpath,
    ...(resumeFrom ? { resumeFrom } : {}),
    // model/effort 同时用于流式卡片的“当前模型/强度”徽标；
    // inheritModelSelection 仅在新建 thread 继承上次 /model 选择时为 true，
    // 调用方收到 thread 事件后才会把它写进 catalog。
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(lastCodexSelection ? { inheritModelSelection: true } : {}),
  };
}

/**
 * 记录代理发出的 session 或 thread 系统事件，并同步项目角色状态。
 *
 * 参数：input 包含事件、会话存储、运行策略和可选项目路由。
 * 返回值：无；函数只更新内存状态并安排持久化。
 */
export function recordRunSessionEvent(input: RecordRunSessionEventInput): void {
  if (input.event.type !== 'system') return;
  if (input.capability.agentId === 'claude' && input.event.sessionId) {
    const cwdRealpath = input.event.cwd ?? input.policy.cwdRealpath;
    input.sessions.set(input.scopeId, input.event.sessionId, cwdRealpath);
    input.sessionCatalog?.upsertActive({
      scopeId: input.scopeId,
      agentId: 'claude',
      cwdRealpath,
      policyFingerprint: input.policy.policyFingerprint,
      sessionId: input.event.sessionId,
    });
    return;
  }
  if (input.capability.agentId === 'codex' && input.event.threadId) {
    if (input.projectRoute && input.projectStore) {
      input.projectStore.setRoleThread(
        input.projectRoute.project.id,
        input.projectRoute.role,
        input.event.threadId,
      );
      // setRoleThread 会把新 thread 的旧覆盖清空，再写入本次继承的设置。
      if (input.model !== undefined) {
        input.projectStore.setRoleModel(
          input.projectRoute.project.id,
          input.projectRoute.role,
          input.model,
        );
      }
      if (input.reasoningEffort !== undefined) {
        input.projectStore.setRoleReasoningEffort(
          input.projectRoute.project.id,
          input.projectRoute.role,
          input.reasoningEffort,
        );
      }
    }
    input.sessionCatalog?.upsertActive({
      scopeId: input.scopeId,
      agentId: 'codex',
      cwdRealpath: input.policy.cwdRealpath,
      policyFingerprint: input.policy.policyFingerprint,
      threadId: input.event.threadId,
      ...(input.model !== undefined ? { threadModel: input.model } : {}),
      ...(input.reasoningEffort !== undefined
        ? { threadReasoningEffort: input.reasoningEffort }
        : {}),
    });
    // 只有收到 thread 系统事件才确认新 thread 已经创建；如果启动失败，
    // 该标记会保留到下一条消息，避免失败后恢复旧上下文。
    input.sessions.clearThreadStartSource(input.scopeId, 'clear');
  }
}

/**
 * 持久化一次运行的成功、取消或异常摘要，供下次启动诊断。
 *
 * 参数：input 包含运行摘要、会话身份和可选项目角色路由。
 * 返回值：无；空摘要不会写入存储。
 */
export function recordRunSummary(input: RecordRunSummaryInput): void {
  const summary = redactDiagnosticText(input.summary).trim().slice(0, 1_000);
  if (!summary) return;
  const identity = {
    scopeId: input.scopeId,
    agentId: input.capability.agentId,
    cwdRealpath: input.policy.cwdRealpath,
    policyFingerprint: input.policy.policyFingerprint,
  };
  input.sessionCatalog?.setLastSummary(identity, summary);
  if (input.projectRoute && input.projectStore && input.capability.agentId === 'codex') {
    input.projectStore.setRoleSummary(input.projectRoute.project.id, input.projectRoute.role, summary);
  }
}
