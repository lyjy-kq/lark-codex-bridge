/**
 * 本文件实现飞书消息可调用的桥接器命令及其状态管理逻辑。
 *
 * 命令层统一负责权限检查后的回复、会话操作、Codex 原生命令调用，
 * 并将可交互操作委托给卡片渲染器和回调分发器。
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute } from 'node:path';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { claudeCapability, codexCapability } from '../agent/capability';
import { isMissingCodexThreadError } from '../agent/codex/app-server';
import type {
  NativeCommandClient,
  NativeGoalSummary,
  NativeModelSummary,
  NativeReasoningEffortOption,
  NativeThreadSettingsUpdate,
} from '../agent/native-commands';
import {
  DEFAULT_MODEL,
  normalizeModelSelection,
  resolveModelArg,
  supportedModels,
} from '../agent/models';
import type { AgentAdapter } from '../agent/types';
import type { ActiveRuns } from '../bot/active-runs';
import {
  accountCurrentCard,
  accountFailureCard,
  accountFormCard,
  accountSuccessCard,
} from '../card/account-cards';
import {
  configCancelledCard,
  configFailedCard,
  configFormCard,
  configSavedCard,
  groupMsgScopeGrantCard,
  groupMsgScopeGrantedCard,
} from '../card/config-card';
import {
  fileActionErrorCard,
  fileBrowserCard,
  filePreviewCard,
  fileSearchCard,
  fileUploadingCard,
  fileUploadResultCard,
} from '../card/file-browser-card';
import { codexModelCard } from '../card/model-card';
import { GROUP_MSG_SCOPE, hasGroupMsgScope } from '../bot/app-scope';
import { requestScopeGrantLink } from '../bot/wizard';
import { forgetManagedCard, sendManagedCard, updateManagedCard } from '../card/managed';
import { helpCard, resumeCard, statusCard, workspacesCard } from '../card/templates';
import type { AppConfig, AppPreferences, MessageReplyMode, TenantBrand } from '../config/schema';
import {
  getAgentStopGraceMs,
  getCotMessages,
  getMaxConcurrentRuns,
  getMaxMessageChars,
  getMaxOutputChars,
  getMaxPendingMessages,
  getMaxPromptChars,
  getMessageReplyMode,
  getOutputThrottleMs,
  getRequireMentionInGroup,
  getRunIdleTimeoutMs,
  getShowToolCalls,
} from '../config/schema';
import type {
  LarkCliIdentityPreset,
  ProfileAccess,
  ProfileConfig,
  ProfileMode,
} from '../config/profile-schema';
import { effectiveLarkCliIdentity } from '../config/profile-schema';
import { resolveAppPaths } from '../config/app-paths';
import { accessToClaudePermissionMode } from '../config/permissions';
import {
  canRunAdminCommand,
  canUseDm,
  canUseGroup,
  type OwnerRefreshState,
} from '../policy/access';
import { buildEncryptedAccountConfig } from '../config/store';
import * as configOps from '../config/config-ops';
import { log, reportMetric } from '../core/logger';
import { renderCard } from '../card/run-renderer';
import {
  finalizeIfRunning,
  initialState,
  markInterrupted,
  reduce,
  type RunState,
} from '../card/run-state';
import { formatRelTime, listRecentSessions, type SessionSummary } from '../session/history';
import {
  listCodexThreadHistory,
  type CodexThreadHistoryEntry,
  type ListCodexThreadHistoryOptions,
} from '../session/codex-history';
import type {
  LastModelSelection,
  SessionCatalog,
  SessionCatalogIdentity,
} from '../session/catalog';
import { isAlive, readAndPrune, resolveTarget } from '../runtime/registry';
import { readUiSidecar } from '../ui/sidecar';
import type { SessionStore } from '../session/store';
import { resolveWorkingDirectory } from '../policy/workspace';
import {
  FileBrowserError,
  listDirectory,
  readFilePreview,
  resolveInsideWorkspace,
  searchWorkspaceFiles,
} from '../files/browser';
import { DriveSyncError, saveFileToFeishuDrive } from '../lark-cli/drive-sync';
import { evaluateRunPolicy } from '../policy/run-policy';
import type { ProcessPool } from '../bot/process-pool';
import type { RunExecutor } from '../runtime/run-executor';
import { RunRejected } from '../runtime/errors';
import { validateAppCredentials } from '../utils/feishu-auth';
import type { WorkspaceStore } from '../workspace/store';
import { createBoundChat, defaultChatName } from '../bot/group';
import { fetchKnownChats, type KnownChat } from '../bot/lark-info';
import { describeMeetingError, type MeetingManager } from '../meeting/manager';
import { isMeetingNo } from '../meeting/api';
import { answerInMeeting, meetingScopeId } from '../meeting/orchestrator';
import type { MeetingSession } from '../meeting/session';
import { hasStructuredLarkCliUserAuth } from '../lark-cli/identity-policy';
import type { ProjectStore } from '../project/store';
import { ProjectStoreError } from '../project/store';
import {
  isProjectRole,
  type ProjectRecord,
  type ProjectRole,
  type ProjectRouteResolution,
} from '../project/types';
import type { SandboxMode } from '../config/profile-schema';

export interface Controls {
  profile: string;
  profileConfig: ProfileConfig;
  botOwnerId?: string;
  ownerRefreshState: OwnerRefreshState;
  ownerRefreshedAt?: number;
  ownerRefreshError?: string;
  refreshOwner(channel?: LarkChannel): Promise<void>;
  /** Restart the bridge in-process: disconnect WS, kill claude runs, reload
   * config, reconnect with the new credentials. */
  restart(opts?: { wait?: boolean }): Promise<void>;
  /** Stop this whole process gracefully (disconnect + exit). Used by /exit
   * when the user targets the receiving process itself. */
  exit(): Promise<void>;
  /** Path to the config file the bridge was started with. */
  configPath: string;
  /** The current app config (snapshot at startChannel time). */
  cfg: AppConfig;
  /** This process's short id in the registry. Used by /ps to highlight the
   * receiving process and by /exit to detect self-target. */
  processId: string;
  /** Groups the bot currently belongs to, used to render and bulk-manage access. */
  knownChats?: KnownChat[];
  /** In-meeting agent manager; present only while the channel is connected and
   * `meeting.enabled` is on. Late-bound by startChannel. */
  meeting?: MeetingManager;
}

export interface CommandContext {
  channel: LarkChannel;
  msg: NormalizedMessage;
  /**
   * Session scope string. For p2p / regular group it equals `msg.chatId`;
   * for topic groups it's `${chatId}:${threadId}` (so each topic gets its
   * own session / cwd / active-run). All handlers should read/write
   * session / workspace / activeRuns through this — never through
   * `msg.chatId` directly.
   */
  scope: string;
  /** Resolved chat mode for `msg.chatId`. Used by /status to surface the
   * scope semantic to the user (`topic` shows "话题独立 session"). */
  chatMode: 'p2p' | 'group' | 'topic';
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  sessionCatalogIdentity?: SessionCatalogIdentity;
  workspaces: WorkspaceStore;
  /** 项目注册表；存在时群聊路由只允许访问已绑定项目。 */
  projectStore?: ProjectStore;
  /** 当前 scope 解析出的项目目录、角色和角色 thread。 */
  projectRoute?: import('../project/types').ProjectRoute;
  /** 当前项目绑定的完整解析结果；失败时禁止命令回退到默认目录。 */
  projectResolution?: ProjectRouteResolution;
  agent: AgentAdapter;
  activeRuns: ActiveRuns;
  processPool?: ProcessPool;
  runExecutor?: RunExecutor;
  controls: Controls;
  codexHistoryProvider?: (
    options: ListCodexThreadHistoryOptions,
  ) => Promise<CodexThreadHistoryEntry[]>;
  claudeHistoryProvider?: (cwd: string, limit: number) => Promise<SessionSummary[]>;
  /** Set when invoked from a CardKit 2.0 form submit. Keys are input `name`s. */
  formValue?: Record<string, unknown>;
  /** True when this invocation came from a card button click rather than a
   * text command. Determines whether to update the existing card vs send a
   * new one. */
  fromCardAction?: boolean;
}

type Handler = (args: string, ctx: CommandContext) => Promise<void>;

interface ResumeCandidate {
  scopeId: string;
  agentId: 'claude' | 'codex';
  cwdRealpath: string;
  policyFingerprint: string;
  sessionId?: string;
  threadId?: string;
  /** Codex thread 原始工作目录；恢复时需要切回该目录。 */
  threadCwdRealpath?: string;
  expiresAt: number;
}

const RESUME_CANDIDATE_TTL_MS = 10 * 60 * 1000;
const resumeCandidates = new Map<string, ResumeCandidate>();
const AUDIT_SAFE_COMMAND_REPLY = '命令已处理。';
const RESUME_APPLIED_REPLY = '已完成，请继续发送下一条消息。';

const handlers: Record<string, Handler> = {
  '/new': handleNew,
  '/reset': handleNew,
  '/clear': handleClear,
  '/model': handleModel,
  '/goal': handleGoal,
  '/cd': handleCd,
  '/ws': handleWs,
  // `/file` 是 `/files` 的常用单数写法，两个入口共用同一张文件浏览器卡片。
  '/file': handleFiles,
  '/files': handleFiles,
  '/resume': handleResume,
  '/status': handleStatus,
  '/help': handleHelp,
  '/account': handleAccount,
  '/config': handleConfig,
  '/stop': handleStop,
  '/timeout': handleTimeout,
  '/ps': handlePs,
  '/exit': handleExit,
  '/doctor': handleDoctor,
  '/reconnect': handleReconnect,
  '/doc': handleDoc,
  '/invite': handleInvite,
  '/remove': handleRemove,
  '/project': handleProject,
  '/role': handleRole,
  '/meeting': handleMeeting,
};

/**
 * Commands that can mutate credentials, lifecycle, filesystem reach, or
 * surface sensitive runtime state. Gated by unified access policy; runtime
 * owner is always allowed, while empty admin list means no listed admins.
 */
const ADMIN_COMMANDS = new Set([
  '/account',
  '/config',
  '/ps',
  '/exit',
  '/reconnect',
  '/doctor',
  '/cd',
  '/ws',
  '/file',
  '/files',
  '/invite',
  '/remove',
  '/project',
  '/role',
  // Joining a meeting makes the bot visible to every participant and exposes
  // meeting content to the agent — owner/admin only.
  '/meeting',
]);

function isAdminCommand(cmd: string): boolean {
  return ADMIN_COMMANDS.has(cmd.startsWith('/') ? cmd : `/${cmd}`);
}

export async function tryHandleCommand(ctx: CommandContext): Promise<boolean> {
  const trimmed = ctx.msg.content.trim();
  if (!trimmed.startsWith('/')) return false;
  const parts = trimmed.split(/\s+/);
  const cmd = parts[0] ?? '';
  const args = parts.slice(1).join(' ');
  const h = handlers[cmd];
  if (!h) return false;
  if (
    ctx.projectResolution &&
    !ctx.projectResolution.ok &&
    cmd !== '/project'
  ) {
    await reply(ctx, ctx.projectResolution.userVisible);
    return true;
  }
  if (
    isAdminCommand(cmd) &&
    !canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok
  ) {
    log.info('command', 'admin-deny', {
      cmd,
      sender: ctx.msg.senderId.slice(-6),
    });
    await reply(ctx, '❌ 此命令仅管理员可用。');
    return true;
  }
  try {
    await h(args, ctx);
  } catch (err) {
    log.fail('command', err, { cmd });
    reportMetric('command_fail', 1, { step: 'dispatch' });
  }
  return true;
}

/** Invoke a named command handler (e.g. from a card button click). */
export async function runCommandHandler(
  name: string,
  args: string,
  ctx: CommandContext,
): Promise<boolean> {
  const h = handlers[`/${name}`];
  if (!h) return false;
  if (
    isAdminCommand(name) &&
    !canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok
  ) {
    log.info('command', 'admin-deny', {
      cmd: name,
      sender: ctx.msg.senderId.slice(-6),
      via: 'card',
    });
    // Card actions can't reply naturally (the `msg` is synthesized); the
    // click is silently denied. The button only renders for users who got
    // the original admin card in the first place, so this is an edge case.
    return true;
  }
  if (ctx.projectResolution && !ctx.projectResolution.ok && name !== 'project') {
    return true;
  }
  try {
    await h(args, ctx);
  } catch (err) {
    log.fail('command', err, { cmd: name });
    reportMetric('command_fail', 1, { step: 'handler' });
  }
  return true;
}

/**
 * Send a plain markdown reply, swallowing any send error. Used by command
 * handlers where a failed reply shouldn't bubble up and crash the bot —
 * losing the message is better than dying.
 */
async function reply(ctx: CommandContext, markdown: string): Promise<void> {
  try {
    await ctx.channel.send(ctx.msg.chatId, { markdown }, commandReplyOptions(ctx));
  } catch (err) {
    log.fail('command', err, { step: 'reply' });
    reportMetric('command_fail', 1, { step: 'reply' });
    if (!isMessageAuditReject(err) || markdown === AUDIT_SAFE_COMMAND_REPLY) return;
    try {
      await ctx.channel.send(
        ctx.msg.chatId,
        { markdown: AUDIT_SAFE_COMMAND_REPLY },
        commandReplyOptions(ctx),
      );
    } catch (fallbackErr) {
      log.fail('command', fallbackErr, { step: 'reply-audit-fallback' });
      reportMetric('command_fail', 1, { step: 'reply-audit-fallback' });
    }
  }
}

function commandReplyOptions(ctx: CommandContext): { replyTo: string; replyInThread?: true } {
  return {
    replyTo: ctx.msg.messageId,
    ...(ctx.chatMode === 'topic' && ctx.msg.threadId ? { replyInThread: true as const } : {}),
  };
}

function isMessageAuditReject(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, unknown>;
  if (record.code === 230028) return true;
  const message = String(record.message ?? record.msg ?? '');
  return /not pass the audit/i.test(message);
}

/** 将命令执行异常转换为可展示给用户的短错误文本。 */
function commandFailureMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 500);
}

function expandTilde(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return `${homedir()}${p.slice(1)}`;
  return p;
}

function isAbsoluteOrTilde(p: string): boolean {
  return isAbsolute(p) || p === '~' || p.startsWith('~/');
}

async function handleNew(args: string, ctx: CommandContext): Promise<void> {
  const trimmed = args.trim();

  // /new chat [name]  — spin up a fresh group chat bound to a fresh session
  if (trimmed === 'chat' || trimmed.startsWith('chat ')) {
    const rawName = trimmed === 'chat' ? '' : trimmed.slice(5).trim();
    return handleNewChat(rawName, ctx);
  }

  const wasRunning = clearCurrentSession(ctx);
  await reply(ctx, wasRunning ? '已中断当前任务并开始新会话。' : '已开始新会话。');
}

/** 中断当前运行、归档旧会话并标记下一次 Codex thread 为 clear。 */
function clearCurrentSession(ctx: CommandContext): boolean {
  const wasRunning = ctx.activeRuns.interrupt(ctx.scope);
  if (ctx.sessionCatalog && ctx.sessionCatalogIdentity) {
    ctx.sessionCatalog.archiveActive({
      ...ctx.sessionCatalogIdentity,
      now: Date.now(),
    });
  }
  if (ctx.controls.profileConfig.agentKind === 'codex') {
    ctx.sessions.markThreadClear(ctx.scope);
  } else {
    ctx.sessions.clear(ctx.scope);
  }
  return wasRunning;
}

/** 将当前 scope 切换到一个新的原生会话，并保留权限与目录边界。 */
async function handleClear(_args: string, ctx: CommandContext): Promise<void> {
  const wasRunning = clearCurrentSession(ctx);
  await reply(ctx, wasRunning ? '已中断当前任务并清空会话。' : '已清空当前会话。');
}

/**
 * 查询或更新 Codex 原生模型和推理强度。
 * 无参数展示当前设置和可用选项；带参数时只允许使用 app-server 返回的
 * 模型及其推理强度。通过 scope 区分只改当前 thread、写目录默认还是
 * 写全局默认；目录默认可以显式设置为跟随全局。
 *
 * @param args `/model` 后面的模型和推理强度参数。
 * @param ctx 当前消息的命令上下文。
 * @returns 完成回复或设置持久化后的异步 Promise。
 */
async function handleModel(args: string, ctx: CommandContext): Promise<void> {
  if (ctx.controls.profileConfig.agentKind !== 'codex') {
    await reply(ctx, '当前 profile 使用 Claude，`/model` 请通过 `/config` 调整。');
    return;
  }

  const cwd = effectiveWorkspaceCwd(ctx);
  if (!cwd) {
    await reply(ctx, '请先使用 `/cd <path>` 选择工作目录。');
    return;
  }

  const client = await createNativeCommandClient(ctx, cwd);
  if (!client) {
    await reply(ctx, 'Codex 管理接口不可用，请检查 profile 的 Codex 配置。');
    return;
  }

  let models: NativeModelSummary[];
  try {
    models = await client.listModels();
  } catch (err) {
    await reply(ctx, `❌ 查询 Codex 模型失败：${commandFailureMessage(err)}`);
    return;
  }
  // 卡片表单提交时参数在 formValue；普通文本命令仍走 args。
  const requested = args.trim() || modelFormRequest(ctx);
  if (!requested) {
    await showCodexModelCard(ctx, models);
    return;
  }

  // 解析作用域前缀：global（全局默认）、dir（目录默认）、dir follow（跟随全局）。
  const tokens = requested.split(/\s+/).filter(Boolean);
  let scope: 'thread' | 'directory' | 'global' | 'directory-follow' = 'thread';
  const first = tokens[0]?.toLowerCase();
  if (first === 'global') {
    scope = 'global';
    tokens.shift();
  } else if (first === 'dir' || first === 'directory') {
    scope = 'directory';
    tokens.shift();
  }
  if (scope === 'directory' && tokens[0]?.toLowerCase() === 'follow') {
    scope = 'directory-follow';
    tokens.shift();
  }
  if (scope === 'directory-follow' && tokens.length > 0) {
    await reply(ctx, '用法：`/model dir follow`');
    return;
  }

  const workspace = await resolveWorkingDirectory(cwd);
  const cwdRealpath = workspace.ok ? workspace.cwdRealpath : cwd;
  if (scope === 'directory-follow') {
    if (!ctx.sessionCatalog) {
      await reply(ctx, '当前环境不支持持久化目录默认模型。');
      return;
    }
    ctx.sessionCatalog.setDirectoryModelSelection(cwdRealpath, { followGlobal: true });
    const result = `✓ 目录默认已设为跟随全局：\`${cwdRealpath}\``;
    if (ctx.fromCardAction) {
      await showCodexModelCard(ctx, models, result);
      return;
    }
    await reply(ctx, result);
    return;
  }
  const isDefaultScope = scope === 'global' || scope === 'directory';
  const defaultScope = scope === 'global' || scope === 'directory' ? scope : undefined;
  if (tokens.length === 0) {
    await reply(
      ctx,
      '用法：`/model <模型 ID> [推理强度]`；`/model global <模型 ID> [推理强度]`；`/model dir <模型 ID> [推理强度]`；`/model dir follow`。',
    );
    return;
  }

  const effortOnly = tokens[0]?.toLowerCase() === 'effort';
  const rawModelToken = effortOnly ? undefined : tokens[0];
  const modelToken = rawModelToken?.toLowerCase() === DEFAULT_MODEL ? DEFAULT_MODEL : rawModelToken;
  const effortToken = tokens[1]?.toLowerCase();
  if (tokens.length > 2 || (effortOnly && !effortToken)) {
    await reply(
      ctx,
      '用法：`/model`；`/model <模型 ID> [推理强度]`；`/model effort <推理强度>`；' +
        '`/model global <模型 ID> [推理强度]`；`/model dir <模型 ID> [推理强度]`；`/model dir follow`。',
    );
    return;
  }

  const selected = modelToken && modelToken !== DEFAULT_MODEL
    ? models.find((model) => model.id === modelToken || model.model === modelToken)
    : undefined;
  if (modelToken && modelToken !== DEFAULT_MODEL && !selected) {
    await reply(ctx, `未找到模型「${modelToken}」。请先使用 /model 查看 Codex 当前可用模型。`);
    return;
  }

  const currentModel = getCodexThreadModel(ctx);
  const currentEffort = getCodexThreadReasoningEffort(ctx);
  const threadId = currentCodexThread(ctx);
  const globalDefault = ctx.sessionCatalog?.getLastModelSelection();
  const directoryDefault = ctx.sessionCatalog?.getDirectoryModelSelection(cwdRealpath);
  const concreteDirectoryDefault =
    directoryDefault && !('followGlobal' in directoryDefault)
      ? directoryDefault
      : undefined;
  const fallbackSelection = concreteDirectoryDefault ?? globalDefault;
  const profileModel = resolveModelArg(
    ctx.controls.profileConfig.agentKind,
    ctx.controls.profileConfig.preferences.model,
  );
  const profileDefaultSelection: LastModelSelection | undefined = profileModel
    ? { model: profileModel, reasoningEffort: null }
    : undefined;
  const baseDefaultSelection =
    scope === 'global'
      ? globalDefault ?? profileDefaultSelection
      : fallbackSelection ?? profileDefaultSelection;
  const baseDefaultModel =
    baseDefaultSelection === undefined
      ? profileModel
      : baseDefaultSelection.model === null
        ? DEFAULT_MODEL
        : baseDefaultSelection.model;
  const effectiveModel = modelToken === DEFAULT_MODEL
    ? DEFAULT_MODEL
    : modelToken
      ? selected?.model ?? selected?.id
      : isDefaultScope
        ? baseDefaultModel
        : currentModel ?? (threadId ? profileModel : fallbackSelection?.model ?? profileModel);
  const modelForEffort = selected ?? models.find((model) => {
    const identifier = effectiveModel && effectiveModel !== DEFAULT_MODEL ? effectiveModel : undefined;
    return identifier ? model.id === identifier || model.model === identifier : model.isDefault;
  });
  const selectedEffort = effortToken;
  const selectedEffortOption = selectedEffort && selectedEffort !== 'default'
    ? modelForEffort?.supportedReasoningEfforts?.find(
        (effort) => effort.reasoningEffort.toLowerCase() === selectedEffort,
      )
    : undefined;
  if (selectedEffort && selectedEffort !== 'default') {
    if (!selectedEffortOption) {
      await reply(
        ctx,
        `模型「${modelForEffort?.id ?? '当前模型'}」不支持推理强度「${selectedEffort}」。` +
          `可用强度：${formatReasoningEfforts(modelForEffort?.supportedReasoningEfforts)}。`,
      );
      return;
    }
  }

  const selectedModel = modelToken === DEFAULT_MODEL ? undefined : selected?.model ?? selected?.id;
  const selectedReasoningEffort = selectedEffort === 'default'
    ? null
    : selectedEffortOption?.reasoningEffort;

  // 默认 scope 需要持久化；thread scope 只改当前 thread，不再自动改默认值。
  if (isDefaultScope && !ctx.sessionCatalog) {
    await reply(ctx, '当前环境不支持持久化默认模型。');
    return;
  }

  const defaultModelForSave =
    modelToken !== undefined
      ? modelToken === DEFAULT_MODEL
        ? null
        : selectedModel ?? null
      : baseDefaultSelection?.model ?? null;
  const defaultEffortForSave =
    effortToken !== undefined ? selectedReasoningEffort ?? null : null;

  // 没有 thread 时只允许保存默认值；当前会话没有可写的设置。
  if (!threadId) {
    if (!defaultScope) {
      await reply(
        ctx,
        '当前还没有 Codex thread。请把下拉框的「应用范围」选择为「设为目录默认」或「设为全局默认」，再点应用。',
      );
      return;
    }
    saveModelDefault(
      ctx,
      defaultScope,
      cwdRealpath,
      defaultModelForSave,
      defaultEffortForSave,
    );
    const result = defaultScopeResult(
      defaultScope,
      cwdRealpath,
      defaultModelForSave,
      defaultEffortForSave,
      models,
    );
    if (ctx.fromCardAction) {
      await showCodexModelCard(ctx, models, result);
      return;
    }
    await reply(ctx, result);
    return;
  }

  const settings: NativeThreadSettingsUpdate = isDefaultScope
    ? { model: defaultModelForSave, reasoningEffort: defaultEffortForSave }
    : {
        ...(modelToken !== undefined ? { model: selectedModel ?? null } : {}),
        ...(effortToken !== undefined
          ? { reasoningEffort: selectedReasoningEffort }
          : {}),
      };

  let settingsToPersist = settings;
  let replacedMissingThread = false;
  try {
    await client.updateSettings(threadId, settings);
  } catch (err) {
    if (!isMissingCodexThreadError(err)) {
      await reply(ctx, `❌ 更新 Codex 模型失败：${commandFailureMessage(err)}`);
      return;
    }
    const replacementSettings = buildReplacementThreadSettings(currentModel, settings);
    let replacementThreadId: string;
    try {
      replacementThreadId = await client.startThreadWithSettings('startup', replacementSettings);
    } catch (replacementError) {
      await reply(ctx, `❌ 更新 Codex 模型失败：${commandFailureMessage(replacementError)}`);
      return;
    }
    replaceCurrentCodexThread(ctx, replacementThreadId);
    settingsToPersist = replacementSettings;
    replacedMissingThread = true;
  }
  persistCodexThreadSettings(ctx, settingsToPersist);

  if (isDefaultScope) {
    saveModelDefault(
      ctx,
      defaultScope!,
      cwdRealpath,
      defaultModelForSave,
      defaultEffortForSave,
    );
  }

  const modelLabel = isDefaultScope
    ? codexSelectionModelLabel(
        models.find(
          (model) =>
            defaultModelForSave !== null &&
            (model.id === defaultModelForSave || model.model === defaultModelForSave),
        ),
        defaultModelForSave,
      )
    : selected?.displayName ?? selected?.id ?? selectedModel ?? effectiveModel ?? DEFAULT_MODEL;
  const effortLabel = isDefaultScope
    ? defaultEffortForSave ?? modelForEffort?.defaultReasoningEffort ?? '模型默认'
    : selectedEffort === 'default'
      ? modelForEffort?.defaultReasoningEffort ?? '模型默认'
      : selectedReasoningEffort ??
        (modelToken !== undefined
          ? modelForEffort?.defaultReasoningEffort ?? '模型默认'
          : currentEffort ?? modelForEffort?.defaultReasoningEffort ?? '模型默认');
  const result = isDefaultScope
    ? defaultScopeResult(defaultScope!, cwdRealpath, defaultModelForSave, defaultEffortForSave, models) +
      (replacedMissingThread ? '（原 thread 已失效，已创建新 thread）' : '')
    : replacedMissingThread
      ? `✓ 原 Codex thread 已失效，已创建新的 thread 并更新设置：模型「${modelLabel}」，推理强度「${effortLabel}」。历史上下文无法恢复。`
      : `✓ 当前 thread 设置已更新：模型「${modelLabel}」，推理强度「${effortLabel}」。`;
  if (ctx.fromCardAction) {
    await showCodexModelCard(ctx, models, result);
    return;
  }
  await reply(ctx, result);
}

/** 持久化一份全局或目录默认模型。 */
function saveModelDefault(
  ctx: CommandContext,
  scope: 'global' | 'directory',
  cwd: string,
  model: string | null,
  reasoningEffort: string | null,
): void {
  if (!ctx.sessionCatalog) return;
  if (scope === 'global') {
    ctx.sessionCatalog.setLastModelSelection({ model, reasoningEffort });
    return;
  }
  ctx.sessionCatalog.setDirectoryModelSelection(cwd, { model, reasoningEffort });
}

/** 生成设置默认模型后的用户可见结果。 */
function defaultScopeResult(
  scope: 'global' | 'directory',
  cwd: string,
  model: string | null,
  reasoningEffort: string | null,
  models: NativeModelSummary[],
): string {
  const summary = models.find(
    (item) => model !== null && (item.id === model || item.model === model),
  );
  const modelLabel = codexSelectionModelLabel(summary, model);
  const effortLabel =
    reasoningEffort ?? summary?.defaultReasoningEffort ?? '模型默认';
  const scopeLabel = scope === 'global' ? '全局默认' : '目录默认';
  const suffix = scope === 'global' ? '' : `\n目录：\`${cwd}\``;
  return `✓ 已设为${scopeLabel}：模型「${modelLabel}」，推理强度「${effortLabel}」。${suffix}`;
}

/** 把保存的模型选择转换成回复里的短标签。 */
function codexSelectionModelLabel(
  selected: NativeModelSummary | undefined,
  model: string | null,
): string {
  if (model === null) return '默认';
  return selected?.displayName ?? selected?.id ?? model;
}

/** 把持久化的默认模型选择格式化成卡片里的短标签。 */
function formatModelSelectionLabel(
  selection: LastModelSelection,
  models: NativeModelSummary[],
): string {
  const model =
    selection.model === null
      ? '默认'
      : models.find(
          (item) => item.id === selection.model || item.model === selection.model,
        )?.displayName ??
        selection.model;
  return `${model} · ${selection.reasoningEffort ?? '模型默认'}`;
}

/** 从 /model 卡片的表单值拼出与文本命令一致的参数串。 */
function modelFormRequest(ctx: CommandContext): string {
  if (!ctx.fromCardAction || !ctx.formValue) return '';
  const scope =
    typeof ctx.formValue.scope === 'string' ? ctx.formValue.scope.trim() : '';
  const model =
    typeof ctx.formValue.model === 'string' ? ctx.formValue.model.trim() : '';
  const effort =
    typeof ctx.formValue.reasoning_effort === 'string'
      ? ctx.formValue.reasoning_effort.trim()
      : '';
  if (!model && !effort) return '';
  const request =
    !model ? `effort ${effort}` : effort ? `${model} ${effort}` : model;
  if (scope === 'directory_follow') return 'dir follow';
  if (scope === 'directory') return `dir ${request}`;
  if (scope === 'global') return `global ${request}`;
  return request;
}

/** 查询、设置或清除当前 Codex thread 的原生 goal。 */
async function handleGoal(args: string, ctx: CommandContext): Promise<void> {
  if (ctx.controls.profileConfig.agentKind !== 'codex') {
    await reply(ctx, '`/goal` 是 Codex 原生命令，当前 profile 不支持。');
    return;
  }
  const cwd = effectiveWorkspaceCwd(ctx);
  const threadId = currentCodexThread(ctx);
  if (!cwd || !threadId) {
    await reply(ctx, '当前还没有 Codex thread，请先发送一条任务后再使用 `/goal`。');
    return;
  }
  const client = await createNativeCommandClient(ctx, cwd);
  if (!client) {
    await reply(ctx, 'Codex 管理接口不可用，请检查 profile 的 Codex 配置。');
    return;
  }

  const requested = args.trim();
  if (!requested) {
    let goal: NativeGoalSummary | undefined;
    try {
      goal = await client.getGoal(threadId);
    } catch (err) {
      await reply(ctx, `❌ 查询 Codex goal 失败：${commandFailureMessage(err)}`);
      return;
    }
    await reply(ctx, goal ? formatCodexGoal(goal.objective, goal.status) : '当前 thread 没有设置 goal。');
    return;
  }
  if (requested.toLowerCase() === 'clear') {
    let cleared: boolean;
    try {
      cleared = await client.clearGoal(threadId);
    } catch (err) {
      await reply(ctx, `❌ 清除 Codex goal 失败：${commandFailureMessage(err)}`);
      return;
    }
    await reply(ctx, cleared ? '✓ 已清除当前 thread 的 goal。' : '当前 thread 没有可清除的 goal。');
    return;
  }

  let goal: NativeGoalSummary | undefined;
  try {
    goal = await client.setGoal(threadId, requested);
  } catch (err) {
    await reply(ctx, `❌ 设置 Codex goal 失败：${commandFailureMessage(err)}`);
    return;
  }
  await reply(ctx, goal ? `✓ 已设置当前 thread 的 goal：\n${formatCodexGoal(goal.objective, goal.status)}` : '✓ goal 已提交。');
}

async function handleNewChat(rawName: string, ctx: CommandContext): Promise<void> {
  const sourceCwd = effectiveWorkspaceCwd(ctx);
  const name = rawName || defaultChatName(ctx.agent.displayName);

  let created;
  try {
    created = await createBoundChat({
      channel: ctx.channel,
      name,
      inviteOpenId: ctx.msg.senderId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await reply(ctx, `❌ 创建群失败：${msg}\n\n确认 bot 已开启 \`im:chat\` 权限。`);
    return;
  }

  // Inherit cwd from the originating chat so the new group starts in the
  // same workspace; otherwise it'll fall back to $HOME.
  if (sourceCwd) {
    ctx.workspaces.setCwd(created.chatId, sourceCwd);
  }

  // Welcome the user inside the new group with a hint about how to start.
  const welcome = sourceCwd
    ? `🎉 群已建好，cwd 继承自原群：\`${sourceCwd}\`\n\n@我 + 任意消息开始对话。`
    : '🎉 群已建好。\n\n@我 + 任意消息开始对话。';
  try {
    await ctx.channel.send(created.chatId, { markdown: welcome });
  } catch (err) {
    console.warn('[new-chat] welcome message failed:', err);
  }

  await reply(
    ctx,
    `✓ 已创建群 **${created.name}**，去新群里继续。`,
  );
}

async function handleCd(args: string, ctx: CommandContext): Promise<void> {
  if (ctx.projectRoute) {
    await reply(ctx, '当前聊天已绑定项目，不能使用 `/cd` 修改项目目录；请使用 `/project bind <名称>`。');
    return;
  }
  const input = args.trim();
  if (!input) {
    await reply(ctx, '用法：`/cd <绝对路径>` 或 `/cd ~/xxx`');
    return;
  }
  if (!isAbsoluteOrTilde(input)) {
    await reply(ctx, '请使用绝对路径，或 `~/xxx` 表示 home 下的子路径。');
    return;
  }
  const absolute = expandTilde(input);
  const workspace = await resolveWorkingDirectory(absolute);
  if (!workspace.ok) {
    await reply(ctx, workspace.userVisible);
    return;
  }
  ctx.activeRuns.interrupt(ctx.scope);
  ctx.workspaces.setCwd(ctx.scope, workspace.cwdRealpath);
  if (ctx.controls.profileConfig.agentKind === 'codex') {
    ctx.sessions.markThreadClear(ctx.scope);
  } else {
    ctx.sessions.clear(ctx.scope);
  }
  await reply(ctx, `✓ 已切换 cwd 到 \`${workspace.cwdRealpath}\`\n（session 已重置）`);
}

async function handleWs(args: string, ctx: CommandContext): Promise<void> {
  if (ctx.projectRoute) {
    await reply(ctx, '当前聊天已绑定项目，不能使用 `/ws` 修改项目目录；请使用 `/project bind <名称>`。');
    return;
  }
  const parts = args.trim().split(/\s+/);
  const sub = parts[0] ?? '';
  const name = parts.slice(1).join(' ').trim();
  switch (sub) {
    case '':
    case 'list':
      return handleWsList(ctx);
    case 'save':
      return handleWsSave(name, ctx);
    case 'use':
      return handleWsUse(name, ctx);
    case 'remove':
    case 'rm':
      return handleWsRemove(name, ctx);
    default:
      await reply(ctx, '用法：`/ws [list|save <name>|use <name>|remove <name>]`');
  }
}

async function handleWsList(ctx: CommandContext): Promise<void> {
  const named = listScopedWorkspaces(ctx);
  const currentCwd = effectiveWorkspaceCwd(ctx);
  const card = workspacesCard(
    currentCwd,
    named,
  );
  await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
}

async function handleWsSave(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws save <name>`');
    return;
  }
  const cwd = effectiveWorkspaceCwd(ctx);
  if (!cwd) {
    await reply(ctx, '当前 chat 未设置 cwd，先用 `/cd` 设置再保存。');
    return;
  }
  ctx.workspaces.saveNamed(scopedWorkspaceName(ctx, name), cwd);
  await reply(ctx, `✓ 工作目录别名已保存：\`${name}\` → ${cwd}`);
}

async function handleWsUse(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws use <name>`');
    return;
  }
  const cwd = getWorkspaceAlias(ctx, name);
  if (!cwd) {
    await reply(ctx, `未找到工作目录别名：\`${name}\``);
    return;
  }
  const workspace = await resolveWorkingDirectory(cwd);
  if (!workspace.ok) {
    await reply(ctx, workspace.userVisible);
    return;
  }
  ctx.activeRuns.interrupt(ctx.scope);
  ctx.workspaces.setCwd(ctx.scope, workspace.cwdRealpath);
  if (ctx.controls.profileConfig.agentKind === 'codex') {
    ctx.sessions.markThreadClear(ctx.scope);
  } else {
    ctx.sessions.clear(ctx.scope);
  }
  await reply(ctx, `✓ 已切换到 \`${name}\` (${workspace.cwdRealpath})\n（session 已重置）`);
}

async function handleWsRemove(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws remove <name>`');
    return;
  }
  if (!removeWorkspaceAlias(ctx, name)) {
    await reply(ctx, `未找到工作目录别名：\`${name}\``);
    return;
  }
  await reply(ctx, `✓ 已删除工作目录别名：\`${name}\``);
}

async function handleDoc(args: string, ctx: CommandContext): Promise<void> {
  void args;
  await reply(ctx, '云文档评论现在不需要绑定工作区；在支持的文档评论里 @bot 即可触发回复。');
}

// ────────────── /files — 单卡片文件浏览器 ──────────────

/** 飞书表单提交后客户端会短暂锁住卡片，过早更新会被回滚。 */
const FILES_FORM_SETTLE_MS = 1_000;

/**
 * `/files` 命令入口。
 *
 * 所有分支最终都只更新同一张 managed card：目录、搜索、预览和云盘保存
 * 结果都复用当前卡片的 messageId，不会每进一层目录新增一条消息。
 */
async function handleFiles(args: string, ctx: CommandContext): Promise<void> {
  const root = effectiveWorkspaceCwd(ctx);
  if (!root) {
    await reply(
      ctx,
      '请先使用 `/cd <path>` 或 `/ws use <name>` 选择工作目录，再浏览文件。',
    );
    return;
  }

  // 表单提交的值在 formValue.path；普通按钮则通过 args 传入路径。
  const formPath =
    typeof ctx.formValue?.path === 'string'
      ? ctx.formValue.path.trim()
      : '';
  const trimmed = args.trim();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const sub = tokens[0] ?? '';
  const rest = tokens.slice(1).join(' ').trim();

  // 表单提交会锁住卡片约 1 秒；同时搜索大仓库可能超过飞书回调时限。
  // 因此先把工作整体挪到后台，1 秒后再更新同一张卡片。
  if (ctx.fromCardAction && ctx.formValue !== undefined) {
    const delayedCtx: CommandContext = { ...ctx, formValue: undefined };
    const target = rest || formPath;
    setTimeout(() => {
      void (async () => {
        try {
          await openFilesTarget(delayedCtx, root, target);
        } catch (err) {
          const message =
            err instanceof FileBrowserError || err instanceof DriveSyncError
              ? err.message
              : commandFailureMessage(err);
          await showFilesCard(
            delayedCtx,
            fileActionErrorCard({ rootLabel: root, message }),
          );
        }
      })().catch((err) => {
        log.fail('command', err, { step: 'files-form-open' });
      });
    }, FILES_FORM_SETTLE_MS);
    return;
  }

  try {
    switch (sub) {
      case 'open':
        // 普通按钮的路径在 rest；只有表单提交时 rest 为空、formPath 才有值。
        await openFilesTarget(ctx, root, rest || formPath);
        return;
      case 'page':
        await openFilesPage(ctx, root, rest);
        return;
      case 'home':
        await showFilesDirectory(ctx, root, '');
        return;
      case 'search':
        await showFilesSearch(ctx, root, rest || formPath);
        return;
      case 'upload':
        await uploadFilesTarget(ctx, root, rest || formPath);
        return;
      default:
        // `/files src/index.ts` 这种自然写法直接当作路径处理。
        await openFilesTarget(ctx, root, trimmed);
        return;
    }
  } catch (err) {
    const message =
      err instanceof FileBrowserError || err instanceof DriveSyncError
        ? err.message
        : commandFailureMessage(err);
    await showFilesCard(
      ctx,
      fileActionErrorCard({ rootLabel: root, message }),
    );
  }
}

/**
 * 打开一个相对路径。
 *
 * 路径不存在时不直接报错，而是回退到文件名/路径搜索，这样用户在输入框
 * 里只记得部分文件名也能找到目标。
 */
async function openFilesTarget(
  ctx: CommandContext,
  root: string,
  rel: string,
): Promise<void> {
  const target = rel.trim();
  if (!target) {
    await showFilesDirectory(ctx, root, '');
    return;
  }

  try {
    const resolved = await resolveInsideWorkspace(root, target);
    if (resolved.kind === 'directory') {
      await showFilesDirectory(ctx, root, resolved.relPath);
      return;
    }
    await showFilesPreview(ctx, root, resolved.relPath, 1);
  } catch (err) {
    if (err instanceof FileBrowserError && err.code === 'not-found') {
      await showFilesSearch(ctx, root, target);
      return;
    }
    throw err;
  }
}

/** 展示目录的指定页。 */
async function showFilesDirectory(
  ctx: CommandContext,
  root: string,
  rel: string,
  page = 1,
): Promise<void> {
  const directory = await listDirectory(root, rel, page);
  await showFilesCard(
    ctx,
    fileBrowserCard({ rootLabel: root, ...directory }),
  );
}

/** 展示文件的指定预览页。 */
async function showFilesPreview(
  ctx: CommandContext,
  root: string,
  rel: string,
  page: number,
): Promise<void> {
  const preview = await readFilePreview(root, rel, page);
  await showFilesCard(
    ctx,
    filePreviewCard({ rootLabel: root, ...preview }),
  );
}

/**
 * 目录/文件共用的分页入口。
 *
 * 卡片按钮把 `{ path, page }` 编码成 JSON 放在 `arg` 里，避免路径中的
 * 空格被命令层拆开。
 */
async function openFilesPage(
  ctx: CommandContext,
  root: string,
  raw: string,
): Promise<void> {
  let rel = raw;
  let page = 1;
  try {
    const parsed = JSON.parse(raw) as { path?: unknown; page?: unknown };
    if (typeof parsed.path === 'string') rel = parsed.path;
    if (typeof parsed.page === 'number' && Number.isFinite(parsed.page)) {
      page = Math.max(1, Math.floor(parsed.page));
    }
  } catch {
    // 不是 JSON 时按“路径 + 第一页”处理。
  }

  const resolved = await resolveInsideWorkspace(root, rel);
  if (resolved.kind === 'directory') {
    await showFilesDirectory(ctx, root, resolved.relPath, page);
    return;
  }
  await showFilesPreview(ctx, root, resolved.relPath, page);
}

/** 按文件名/路径搜索并展示结果。 */
async function showFilesSearch(
  ctx: CommandContext,
  root: string,
  query: string,
): Promise<void> {
  const trimmed = query.trim();
  if (!trimmed) {
    await showFilesDirectory(ctx, root, '');
    return;
  }
  const found = await searchWorkspaceFiles(root, trimmed, 20);
  await showFilesCard(
    ctx,
    fileSearchCard({
      rootLabel: root,
      query: trimmed,
      ...found,
    }),
  );
}

/**
 * 把文件保存到用户云盘：我的空间/<项目名>/<文件名>。
 *
 * 这里直接调用 lark-cli，不创建 agent run；同名文件通过 file_token 原地
 * 覆盖，因此返回的链接不会变化。
 */
async function uploadFilesTarget(
  ctx: CommandContext,
  root: string,
  rel: string,
): Promise<void> {
  const resolved = await resolveInsideWorkspace(root, rel);
  if (resolved.kind !== 'file') {
    await showFilesCard(
      ctx,
      fileActionErrorCard({
        rootLabel: root,
        message: '只能保存文件，目录不能直接保存到云盘。',
        relPath: resolved.relPath,
        retry: false,
      }),
    );
    return;
  }

  const cwdName = basename(root);
  const projectName =
    ctx.projectRoute?.project.name?.trim() ||
    (cwdName && cwdName !== 'default' ? cwdName : ctx.controls.profile);

  // 个人云盘必须以用户身份写入；团队版强制 bot-only，提前给出可行动的提示。
  if (ctx.controls.profileConfig.mode === 'team') {
    await showFilesCard(
      ctx,
      fileActionErrorCard({
        rootLabel: root,
        message:
          '团队版 profile 强制使用应用身份，无法保存到你的个人云盘。请改用个人版 profile。',
        relPath: resolved.relPath,
        retry: false,
      }),
    );
    return;
  }
  if (ctx.controls.profileConfig.larkCli.identityPreset !== 'user-default') {
    await showFilesCard(
      ctx,
      fileActionErrorCard({
        rootLabel: root,
        message:
          '当前 profile 只允许应用身份，无法写入你的个人云盘。请管理员在 `/config` 开启「允许用户身份」，并完成 lark-cli 云盘授权。',
        relPath: resolved.relPath,
        retry: false,
      }),
    );
    return;
  }

  // 卡片回调有响应时限；上传放到后台，先把卡片切到“上传中”，完成后
  // 再原地更新。文本命令没有回调时限，直接等待即可。
  if (ctx.fromCardAction) {
    const channel = ctx.channel;
    const chatId = ctx.msg.chatId;
    const replyOptions = commandReplyOptions(ctx);
    let messageId = ctx.msg.messageId;
    void (async () => {
      messageId = await updateFilesCardInPlace(
        channel,
        chatId,
        messageId,
        replyOptions,
        fileUploadingCard({
          rootLabel: root,
          relPath: resolved.relPath,
          folderName: projectName,
          fileName: basename(resolved.absPath),
        }),
      );
      try {
        const saved = await saveFileToFeishuDrive({
          profile: ctx.controls.profile,
          rootDir: dirname(ctx.controls.configPath),
          configPath: ctx.controls.configPath,
          projectName,
          localPath: resolved.absPath,
          fileName: basename(resolved.absPath),
        });
        await updateFilesCardInPlace(
          channel,
          chatId,
          messageId,
          replyOptions,
          fileUploadResultCard({
            rootLabel: root,
            relPath: resolved.relPath,
            folderName: saved.folderName,
            fileName: saved.fileName,
            ...(saved.url ? { url: saved.url } : {}),
            updated: saved.updated,
          }),
        );
      } catch (err) {
        const message =
          err instanceof DriveSyncError
            ? err.message
            : commandFailureMessage(err);
        await updateFilesCardInPlace(
          channel,
          chatId,
          messageId,
          replyOptions,
          fileActionErrorCard({
            rootLabel: root,
            message,
            relPath: resolved.relPath,
          }),
        );
      }
    })().catch((err) => {
      log.fail('command', err, { step: 'files-upload-background' });
    });
    return;
  }

  try {
    const saved = await saveFileToFeishuDrive({
      profile: ctx.controls.profile,
      rootDir: dirname(ctx.controls.configPath),
      configPath: ctx.controls.configPath,
      projectName,
      localPath: resolved.absPath,
      fileName: basename(resolved.absPath),
    });
    await showFilesCard(
      ctx,
      fileUploadResultCard({
        rootLabel: root,
        relPath: resolved.relPath,
        folderName: saved.folderName,
        fileName: saved.fileName,
        ...(saved.url ? { url: saved.url } : {}),
        updated: saved.updated,
      }),
    );
  } catch (err) {
    const message =
      err instanceof DriveSyncError ? err.message : commandFailureMessage(err);
    await showFilesCard(
      ctx,
      fileActionErrorCard({
        rootLabel: root,
        message,
        relPath: resolved.relPath,
      }),
    );
  }
}

/**
 * 异步更新文件卡片；managed card 映射丢失时回退成新卡片，并返回实际
 * messageId 供后续更新继续使用。
 */
async function updateFilesCardInPlace(
  channel: CommandContext['channel'],
  chatId: string,
  messageId: string,
  replyOptions: { replyTo: string; replyInThread?: true },
  card: object,
): Promise<string> {
  try {
    await updateManagedCard(channel, messageId, card);
    return messageId;
  } catch (err) {
    log.warn('command', 'files-card-update-fallback', {
      err: String(err),
    });
    const sent = await sendManagedCard(channel, chatId, card, replyOptions);
    return sent.messageId;
  }
}

/**
 * 发送或原地更新文件卡片。
 *
 * 文本命令第一次发一张 managed card；后续按钮点击都更新同一个 messageId。
 * 表单提交需要延迟约 1 秒，否则飞书客户端会把更新覆盖回提交前的状态。
 */
async function showFilesCard(
  ctx: CommandContext,
  card: object,
): Promise<void> {
  const fromFormSubmit =
    ctx.fromCardAction && ctx.formValue !== undefined;

  if (fromFormSubmit) {
    const messageId = ctx.msg.messageId;
    const chatId = ctx.msg.chatId;
    const channel = ctx.channel;
    const replyOptions = commandReplyOptions(ctx);
    setTimeout(() => {
      void updateManagedCard(channel, messageId, card).catch((err) => {
        log.warn('command', 'files-card-update-fallback', {
          err: String(err),
        });
        return sendManagedCard(channel, chatId, card, replyOptions).catch(
          (sendErr) => {
            log.fail('command', sendErr, { step: 'files-card-fallback-send' });
          },
        );
      });
    }, FILES_FORM_SETTLE_MS);
    return;
  }

  if (ctx.fromCardAction) {
    await updateFilesCardInPlace(
      ctx.channel,
      ctx.msg.chatId,
      ctx.msg.messageId,
      commandReplyOptions(ctx),
      card,
    );
    return;
  }
  await sendManagedCard(
    ctx.channel,
    ctx.msg.chatId,
    card,
    commandReplyOptions(ctx),
  );
}

/** 处理项目注册、群聊绑定和项目状态命令。 */
async function handleProject(args: string, ctx: CommandContext): Promise<void> {
  if (!ctx.projectStore) {
    await reply(ctx, '项目管理未启用，请重启桥接器加载项目注册表。');
    return;
  }
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const sub = (parts.shift() ?? 'list').toLowerCase();
  try {
    switch (sub) {
      case 'list':
        await reply(ctx, formatProjectList(ctx.projectStore));
        return;
      case 'add':
        await handleProjectAdd(parts, ctx);
        return;
      case 'delete':
        await handleProjectDelete(parts, ctx);
        return;
      case 'open':
        await handleProjectOpen(parts, ctx);
        return;
      case 'bind':
        await handleProjectBind(parts, ctx);
        return;
      case 'status':
        await handleProjectStatus(ctx);
        return;
      case 'enable':
      case 'disable':
        await handleProjectEnabled(sub === 'enable', parts, ctx);
        return;
      case 'write':
        await handleProjectWrite(parts, ctx);
        return;
      case 'unbind':
        if (ctx.projectStore.unbindScope(ctx.scope)) {
          await reply(ctx, '✓ 已解除当前聊天的项目绑定。');
        } else {
          await reply(ctx, '当前聊天没有项目绑定。');
        }
        return;
      default:
        await reply(
          ctx,
          '用法：`/project list`、`/project add <名称> <绝对路径>`、`/project delete <名称> confirm`、`/project open <名称> [绝对路径]`、`/project bind <名称>`、`/project status`、`/project enable|disable <名称>`、`/project write <名称> on|off`、`/project unbind`',
        );
    }
  } catch (err) {
    if (err instanceof ProjectStoreError) {
      await reply(ctx, `❌ ${err.message}`);
      return;
    }
    throw err;
  }
}

/** 创建一个项目群聊并把新群绑定到已登记或刚登记的项目。 */
async function handleProjectOpen(parts: string[], ctx: CommandContext): Promise<void> {
  const identifier = parts.shift()?.trim() ?? '';
  if (!identifier) {
    await reply(ctx, '用法：`/project open <项目名称> [绝对路径]`');
    return;
  }
  const requestedPath = parts.join(' ').trim();
  const project = requestedPath
    ? (
        await registerOrReuseProject(ctx, identifier, expandTilde(requestedPath), {
          allowOutsideRoots: true,
        })
      ).project
    : ctx.projectStore!.findProject(identifier);
  if (!project) throw new ProjectStoreError('project-not-found', `未找到已登记项目：${identifier}`);
  if (!project.enabled) {
    throw new ProjectStoreError('project-disabled', `项目已停用：${project.name}`);
  }
  const created = await createBoundChat({
    channel: ctx.channel,
    name: requestedPath ? project.name : `Agent · ${project.name}`,
    inviteOpenId: ctx.msg.senderId,
  });
  let accessPersisted = true;
  try {
    await saveAccessConfig(ctx, (current) => {
      if (current.allowedChats.includes(created.chatId)) return current;
      return {
        ...current,
        allowedChats: [...current.allowedChats, created.chatId],
      };
    });
  } catch (err) {
    accessPersisted = false;
    log.warn('project', 'open-chat-access-persist-failed', {
      chatId: created.chatId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
  ctx.projectStore!.bindScope(created.chatId, project.id, 'implementer');
  await reply(
    ctx,
    `✓ 已创建并绑定项目群「${created.name}」。\n项目：${project.name}\n目录：\`${project.cwdRealpath}\`\n${
      accessPersisted
        ? '已加入群聊响应白名单。'
        : '⚠️ 群聊白名单写入失败，请在新群执行 `/invite group` 后再使用。'
    }\n请进入新群发送任务。`,
  );
  await ctx.channel.send(created.chatId, {
    markdown: `🎯 当前群已绑定项目 **${project.name}**\n目录：\`${project.cwdRealpath}\`\n默认角色：\`implementer\`\n${
      accessPersisted ? '群聊已加入响应白名单。' : '请管理员先执行 `/invite group`。'
    }\n发送任务即可开始。`,
  });
}

/**
 * 登记项目；同名同目录时直接复用已有记录。
 *
 * `/project add` 和 `/project open <名称> <路径>` 都可能被重复执行。
 * 只要名称和真实目录都一致，就说明目标状态已经达成，不应报
 * duplicate-name；否则用户先 add 再带路径 open 时会永远建不出项目群。
 */
async function registerOrReuseProject(
  ctx: CommandContext,
  name: string,
  requestedPath: string,
  options: { allowOutsideRoots?: boolean } = {},
): Promise<{ project: ProjectRecord; reused: boolean }> {
  const existing = ctx.projectStore!.findProject(name);
  if (existing) {
    const workspace = await resolveWorkingDirectory(requestedPath);
    if (workspace.ok && workspace.cwdRealpath === existing.cwdRealpath) {
      return { project: existing, reused: true };
    }
  }
  const project = await ctx.projectStore!.addProject(name, requestedPath, options);
  return { project, reused: false };
}

/** 注册一个管理员指定的本地项目路径。 */
async function handleProjectAdd(parts: string[], ctx: CommandContext): Promise<void> {
  if (parts.length < 2) {
    await reply(ctx, '用法：`/project add <名称> <绝对路径>`');
    return;
  }
  const name = parts.shift()!;
  const requestedPath = parts.join(' ');
  const { project, reused } = await registerOrReuseProject(
    ctx,
    name,
    expandTilde(requestedPath),
  );
  await reply(
    ctx,
    `${reused ? '✓ 项目已登记' : '✓ 已登记项目'}「${project.name}」：\`${project.cwdRealpath}\`\n` +
      `可执行 \`/project open ${project.name}\` 创建并绑定项目群；已有群可进群执行 \`/project bind ${project.name}\`。`,
  );
}

/**
 * 删除项目及其目录内容。
 *
 * 第一次执行只展示目标路径和风险提示；必须显式追加 `confirm`
 * 才会真正递归删除，避免群里误触。
 */
async function handleProjectDelete(parts: string[], ctx: CommandContext): Promise<void> {
  const identifier = parts.shift()?.trim() ?? '';
  if (!identifier) {
    await reply(ctx, '用法：`/project delete <名称> confirm`');
    return;
  }
  const project = ctx.projectStore!.findProject(identifier);
  if (!project) {
    throw new ProjectStoreError('project-not-found', `未找到已登记项目：${identifier}`);
  }
  const confirmed = (parts.shift() ?? '').toLowerCase() === 'confirm';
  if (!confirmed) {
    await reply(
      ctx,
      `⚠️ 将永久删除项目「${project.name}」及其目录内全部内容：\n\`${project.cwdRealpath}\`\n\n此操作不可恢复。确认请发送：\n\`/project delete ${project.name} confirm\``,
    );
    return;
  }

  // 当前聊天正绑定该项目时，先中断正在跑的任务，避免边删边写。
  const binding = ctx.projectStore!.bindingFor(ctx.scope);
  if (binding?.projectId === project.id) {
    ctx.activeRuns.interrupt(ctx.scope);
  }
  const deleted = await ctx.projectStore!.deleteProject(project.id, { deleteFiles: true });
  await reply(ctx, `✓ 已删除项目「${deleted.name}」及目录内容：\`${deleted.cwdRealpath}\``);
}

/** 将项目注册表转换为简洁的管理员列表。 */
function formatProjectList(projectStore: ProjectStore): string {
  const projects = projectStore.listProjects();
  if (projects.length === 0) return '当前没有已登记项目。\n使用 `/project add <名称> <绝对路径>` 添加。';
  return [
    '已登记项目：',
    ...projects.map(
      (project) =>
        `- **${project.name}** · ${project.enabled ? '启用' : '停用'} · ${project.implementerWrite ? '可写' : '只读'} · \`${project.cwdRealpath}\``,
    ),
  ].join('\n');
}

/** 将当前群聊或话题 scope 绑定到指定项目。 */
async function handleProjectBind(parts: string[], ctx: CommandContext): Promise<void> {
  const identifier = parts.join(' ').trim();
  if (!identifier) {
    await reply(ctx, '用法：`/project bind <项目名称>`');
    return;
  }
  if (ctx.chatMode === 'p2p') {
    await reply(ctx, '项目绑定应在项目群聊中执行；私聊可使用 `/project list` 查看项目。');
    return;
  }
  const route = ctx.projectStore!.bindScope(ctx.scope, identifier);
  await reply(
    ctx,
    `✓ 当前聊天已绑定项目「${route.project.name}」。\n目录：\`${route.project.cwdRealpath}\`\n角色：\`${route.role}\``,
  );
}

/** 展示当前聊天绑定的项目、目录、角色和 thread 状态。 */
async function handleProjectStatus(ctx: CommandContext): Promise<void> {
  const resolution = await ctx.projectStore!.resolveScope(ctx.scope);
  if (!resolution.ok) {
    await reply(ctx, resolution.userVisible);
    return;
  }
  if (!resolution.route) {
    await reply(ctx, '当前聊天未绑定项目。');
    return;
  }
  const { project, role, threadId, threadModel } = resolution.route;
  await reply(
    ctx,
    `项目：**${project.name}**\n目录：\`${project.cwdRealpath}\`\n状态：${project.enabled ? '启用' : '停用'}\n角色：\`${role}\`\n写入：${project.implementerWrite ? 'implementer 可写' : '只读'}\nthread：${threadId ? `\`${threadId}\`` : '未建立'}\n模型覆盖：${threadModel === undefined ? '未设置' : threadModel ?? '默认'}`,
  );
}

/** 启用或停用一个已登记项目。 */
async function handleProjectEnabled(
  enabled: boolean,
  parts: string[],
  ctx: CommandContext,
): Promise<void> {
  const identifier = parts.join(' ').trim();
  if (!identifier) {
    await reply(ctx, `用法：\`/project ${enabled ? 'enable' : 'disable'} <名称>\``);
    return;
  }
  const project = ctx.projectStore!.setEnabled(identifier, enabled);
  await reply(ctx, `✓ 项目「${project.name}」已${enabled ? '启用' : '停用'}。`);
}

/** 切换指定项目 implementer 的写权限，并保留 planner/reviewer 的只读边界。 */
async function handleProjectWrite(parts: string[], ctx: CommandContext): Promise<void> {
  if (parts.length < 2) {
    await reply(ctx, '用法：`/project write <名称> on|off`');
    return;
  }
  const requested = parts.at(-1)?.toLowerCase();
  if (requested !== 'on' && requested !== 'off') {
    await reply(ctx, '用法：`/project write <名称> on|off`');
    return;
  }
  const identifier = parts.slice(0, -1).join(' ').trim();
  if (!identifier) {
    await reply(ctx, '用法：`/project write <名称> on|off`');
    return;
  }
  const project = ctx.projectStore!.setImplementerWrite(identifier, requested === 'on');
  await reply(
    ctx,
    `✓ 项目「${project.name}」的 implementer 写权限已${project.implementerWrite ? '开启' : '关闭'}。planner 和 reviewer 仍为只读。`,
  );
}

/** 在已绑定项目的聊天中切换 planner、implementer 或 reviewer 角色。 */
async function handleRole(args: string, ctx: CommandContext): Promise<void> {
  if (!ctx.projectStore) {
    await reply(ctx, '项目管理未启用，请重启桥接器加载项目注册表。');
    return;
  }
  const role = args.trim().toLowerCase();
  if (!isProjectRole(role)) {
    await reply(ctx, '用法：`/role planner`、`/role implementer` 或 `/role reviewer`');
    return;
  }
  const route = ctx.projectStore.setRole(ctx.scope, role as ProjectRole);
  if (!route) {
    await reply(ctx, '当前聊天尚未绑定项目，请先执行 `/project bind <名称>`。');
    return;
  }
  ctx.activeRuns.interrupt(ctx.scope);
  await reply(ctx, `✓ 当前项目角色已切换为 \`${route.role}\`，后续消息使用独立 Codex thread。`);
}

const WORKSPACE_NAME_SEPARATOR = '\u001f';

function scopedWorkspaceName(ctx: CommandContext, name: string): string {
  return [
    ctx.controls.profile,
    ctx.controls.botOwnerId ?? 'owner-unknown',
    ctx.scope,
    name,
  ].join(WORKSPACE_NAME_SEPARATOR);
}

function workspaceAliasKeys(ctx: CommandContext, name: string): string[] {
  return [scopedWorkspaceName(ctx, name), name];
}

function getWorkspaceAlias(ctx: CommandContext, name: string): string | undefined {
  for (const key of workspaceAliasKeys(ctx, name)) {
    const cwd = ctx.workspaces.getNamed(key);
    if (cwd) return cwd;
  }
  return undefined;
}

function removeWorkspaceAlias(ctx: CommandContext, name: string): boolean {
  const scopedKey = scopedWorkspaceName(ctx, name);
  if (ctx.workspaces.removeNamed(scopedKey)) return true;
  return ctx.workspaces.removeNamed(name);
}

function isLegacyWorkspaceAlias(key: string): boolean {
  return key !== '' && !key.includes(WORKSPACE_NAME_SEPARATOR);
}

function listScopedWorkspaces(ctx: CommandContext): Record<string, string> {
  const prefix = scopedWorkspaceName(ctx, '');
  const named = ctx.workspaces.listNamed();
  const scoped: Record<string, string> = {};
  for (const [key, cwd] of Object.entries(named)) {
    if (!key.startsWith(prefix)) continue;
    const displayName = key.slice(prefix.length);
    if (displayName) scoped[displayName] = cwd;
  }
  for (const [key, cwd] of Object.entries(named)) {
    if (isLegacyWorkspaceAlias(key) && scoped[key] === undefined) scoped[key] = cwd;
  }
  return scoped;
}

async function handleResume(args: string, ctx: CommandContext): Promise<void> {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const sub = parts[0] ?? '';
  const rest = parts.slice(1).join(' ').trim();

  if (sub === 'use' && rest) {
    return applyResume(rest, ctx);
  }

  // `/resume all [N]` 跨目录列出 Codex 全部 thread；`here` 只列当前目录。
  // 私聊默认 all，让飞书里可以直接接上 Codex Desktop / CLI 的会话。
  const wantsHere = sub === 'here';
  const wantsAll = sub === 'all' || (!wantsHere && !ctx.projectRoute);
  const limitToken = sub === 'all' || wantsHere ? parts[1] : sub;
  const n = Number.parseInt(limitToken ?? '', 10);
  const limit = Number.isFinite(n) && n > 0 && n <= 20 ? n : 5;
  const canSwitchCwd = canRunAdminCommand(
    ctx.controls.profileConfig,
    ctx.controls,
    ctx.msg.senderId,
  ).ok;
  const allCwds = wantsAll && !ctx.projectRoute && canSwitchCwd;

  const cwd = selectedResumeCwd(ctx);
  if (!cwd) {
    await reply(ctx, '请先使用 /cd <path> 选择工作目录，再查看或恢复会话。');
    return;
  }

  if (ctx.chatMode !== 'p2p' && !ctx.projectRoute) {
    await reply(ctx, '群聊中不展示历史会话详情。请私聊 bot 使用 `/resume` 查看和选择历史会话。');
    return;
  }

  if (ctx.controls.profileConfig.agentKind === 'codex') {
    const identity = ctx.sessionCatalogIdentity;
    const entry =
      ctx.sessionCatalog && identity
        ? ctx.sessionCatalog.activeFor(identity)
        : undefined;
    const projectThreadId =
      ctx.projectRoute && ctx.projectStore
        ? ctx.projectStore.roleThread(ctx.projectRoute.project.id, ctx.projectRoute.role)?.threadId
        : undefined;
    const currentThreadId = ctx.projectRoute ? projectThreadId : entry?.threadId;
    const history = identity
      ? await listCodexResumeHistory(ctx, cwd, limit, { allCwds })
      : [];
    if (history.length > 0 && identity) {
      const entries = await Promise.all(history.map(async (thread) => {
        // 跨目录恢复前先验证 thread 原目录；失败时只展示路径，不切换 cwd。
        let threadCwdRealpath: string | undefined;
        if (allCwds) {
          const workspace = await resolveWorkingDirectory(thread.cwd);
          if (workspace.ok) threadCwdRealpath = workspace.cwdRealpath;
        }
        const nonce = issueResumeCandidate(identity, {
          threadId: thread.threadId,
          ...(threadCwdRealpath && threadCwdRealpath !== identity.cwdRealpath
            ? { threadCwdRealpath }
            : {}),
        });
        const cwdLabel = threadCwdRealpath ?? thread.cwd;
        return {
          sessionId: nonce,
          displayId: thread.threadId,
          preview: thread.name || thread.preview,
          relTime: formatRelTime(thread.updatedAtMs),
          detail: allCwds
            ? `Codex · ${cwdLabel}${threadCwdRealpath ? '' : '（目录不可用）'}`
            : `Codex · ${thread.source}`,
          current: thread.threadId === currentThreadId,
        };
      }));
      const hint = ctx.projectRoute
        ? '当前项目只显示该目录下的 Codex 会话。'
        : allCwds
          ? '跨目录显示 Codex 全部会话；发送 `/resume here` 只看当前目录。'
          : wantsAll && !canSwitchCwd
            ? '跨目录恢复仅限管理员；当前只显示此 cwd。'
            : '发送 `/resume all` 可查看其他目录的 Codex 会话。';
      const card = resumeCard(cwd, entries, { allCwds, hint });
      await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
      return;
    }
    if (ctx.projectRoute && identity && projectThreadId) {
      const nonce = issueResumeCandidate(identity, { threadId: projectThreadId });
      await reply(
        ctx,
        `当前 \`${ctx.projectRoute.role}\` 角色 thread 可恢复。\n使用 \`/resume use ${nonce}\` 恢复（10 分钟内有效）。`,
      );
      return;
    }
    if (entry?.threadId && identity) {
      const nonce = issueResumeCandidate(identity, { threadId: entry.threadId });
      await reply(
        ctx,
        `当前 Codex thread 可恢复。\n使用 \`/resume use ${nonce}\` 恢复（10 分钟内有效）。`,
      );
      return;
    }
    const hint = allCwds
      ? '跨目录显示 Codex 全部会话；发送 `/resume here` 只看当前目录。'
      : '发送 `/resume all` 可查看其他目录的 Codex 会话。';
    const card = resumeCard(cwd, [], { allCwds, hint });
    await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
    return;
  }

  const sessions = await listClaudeResumeHistory(ctx, cwd, limit);
  const currentSession = ctx.sessions.getRaw(ctx.scope);
  const identity = ctx.sessionCatalogIdentity;
  const entries = sessions.map((s) => ({
    sessionId: identity
      ? issueResumeCandidate(identity, { sessionId: s.sessionId })
      : s.sessionId,
    displayId: s.sessionId,
    preview: s.preview,
    relTime: formatRelTime(s.mtime),
    lineCount: s.lineCount,
    current: s.sessionId === currentSession?.sessionId,
  }));
  const card = resumeCard(cwd, entries);
  await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
}

async function applyResume(sessionId: string, ctx: CommandContext): Promise<void> {
  if (ctx.sessionCatalog && ctx.sessionCatalogIdentity) {
    const entry = ctx.sessionCatalog.activeFor(ctx.sessionCatalogIdentity);
    const resolved = consumeResumeCandidate(sessionId, ctx.sessionCatalogIdentity);
    if (resolved) {
      ctx.activeRuns.interrupt(ctx.scope);
      if (ctx.sessionCatalogIdentity.agentId === 'codex') {
        let identity = ctx.sessionCatalogIdentity;
        let switchedCwd: string | undefined;
        const targetCwd = resolved.threadCwdRealpath;
        if (targetCwd && targetCwd !== identity.cwdRealpath && !ctx.projectRoute) {
          if (
            !canRunAdminCommand(
              ctx.controls.profileConfig,
              ctx.controls,
              ctx.msg.senderId,
            ).ok
          ) {
            await reply(ctx, '跨目录恢复仅限管理员。');
            return;
          }
          const workspace = await resolveWorkingDirectory(targetCwd);
          if (!workspace.ok) {
            await reply(ctx, `无法恢复该 Codex 会话：${workspace.userVisible}`);
            return;
          }
          const nextIdentity = await sessionIdentityForCwd(ctx, workspace.cwdRealpath);
          if (!nextIdentity) {
            await reply(ctx, '当前权限策略不允许切换到该会话目录。');
            return;
          }
          // 切换 cwd 后，后续消息必须落在新目录的 catalog 身份上，
          // 否则下一次运行会找不到刚恢复的 thread。
          ctx.workspaces.setCwd(ctx.scope, workspace.cwdRealpath);
          identity = nextIdentity;
          switchedCwd = workspace.cwdRealpath;
        }
        if (ctx.projectRoute && ctx.projectStore && resolved.threadId) {
          ctx.projectStore.setRoleThread(
            ctx.projectRoute.project.id,
            ctx.projectRoute.role,
            resolved.threadId,
          );
        }
        ctx.sessionCatalog.upsertActive({
          ...identity,
          threadId: resolved.threadId!,
        });
        await reply(
          ctx,
          switchedCwd
            ? `✓ 已恢复 Codex 会话，cwd 已切换到 \`${switchedCwd}\`。请继续发送下一条消息。`
            : RESUME_APPLIED_REPLY,
        );
        return;
      } else {
        ctx.sessionCatalog.upsertActive({
          scopeId: ctx.sessionCatalogIdentity.scopeId,
          agentId: 'claude',
          cwdRealpath: ctx.sessionCatalogIdentity.cwdRealpath,
          policyFingerprint: ctx.sessionCatalogIdentity.policyFingerprint,
          sessionId: resolved.sessionId!,
        });
        ctx.sessions.set(ctx.scope, resolved.sessionId!, ctx.sessionCatalogIdentity.cwdRealpath);
      }
      await reply(ctx, RESUME_APPLIED_REPLY);
      return;
    }
    if (ctx.sessionCatalogIdentity.agentId === 'codex') {
      await reply(ctx, '当前上下文不可恢复这个会话，请先用 `/resume` 重新生成恢复候选。');
      return;
    }
    const expected = entry?.sessionId;
    if (expected !== sessionId) {
      await reply(ctx, '当前上下文不可恢复这个会话，请重新选择当前工作区和权限策略下的会话。');
      return;
    }
    ctx.activeRuns.interrupt(ctx.scope);
    if (ctx.sessionCatalogIdentity.agentId === 'claude') {
      ctx.sessions.set(ctx.scope, sessionId, ctx.sessionCatalogIdentity.cwdRealpath);
    }
    await reply(ctx, RESUME_APPLIED_REPLY);
    return;
  }

  if (ctx.controls.profileConfig.agentKind === 'codex') {
    await reply(ctx, '当前上下文没有可恢复的 Codex thread，请先在当前工作区完成一次运行。');
    return;
  }

  const cwd = selectedResumeCwd(ctx);
  if (!cwd) {
    await reply(ctx, '请先使用 /cd <path> 选择工作目录，再查看或恢复会话。');
    return;
  }
  ctx.activeRuns.interrupt(ctx.scope);
  ctx.sessions.set(ctx.scope, sessionId, cwd);
  await reply(ctx, RESUME_APPLIED_REPLY);
}

/**
 * 按指定 cwd 重新计算当前聊天的 session catalog 身份。
 *
 * 跨目录恢复会先切换聊天 cwd；catalog key 和权限指纹都包含 cwd，
 * 因此必须用新目录重新跑一次权限策略，不能复用旧身份。
 */
async function sessionIdentityForCwd(
  ctx: CommandContext,
  cwd: string,
): Promise<SessionCatalogIdentity | undefined> {
  const workspace = await resolveWorkingDirectory(cwd);
  if (!workspace.ok) return undefined;
  const access =
    ctx.chatMode === 'p2p'
      ? canUseDm(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId)
      : canUseGroup(
          ctx.controls.profileConfig,
          ctx.controls,
          ctx.msg.chatId,
          ctx.msg.senderId,
        );
  if (!access.ok) return undefined;
  const capability =
    ctx.controls.profileConfig.agentKind === 'codex'
      ? codexCapability(ctx.controls.profileConfig)
      : claudeCapability(ctx.controls.profileConfig);
  const policy = evaluateRunPolicy({
    scope: {
      source: 'im',
      chatId: ctx.msg.chatId,
      actorId: ctx.msg.senderId,
      ...(ctx.chatMode === 'topic' && ctx.msg.threadId
        ? { threadId: ctx.msg.threadId }
        : {}),
    },
    attachments: [],
    prompt: '',
    requestedCwd: cwd,
    cwdRealpath: workspace.cwdRealpath,
    access,
    capability,
    profileConfig: ctx.controls.profileConfig,
    now: Date.now(),
    codexHome: ctx.controls.profileConfig.codex?.codexHome,
    inheritCodexHome: ctx.controls.profileConfig.codex?.inheritCodexHome,
    ...(ctx.projectRoute
      ? {
          projectRole: ctx.projectRoute.role,
          projectId: ctx.projectRoute.project.id,
          projectImplementerWrite: ctx.projectRoute.project.implementerWrite,
        }
      : {}),
  });
  if (!policy.ok) return undefined;
  return {
    scopeId: ctx.scope,
    agentId: capability.agentId,
    cwdRealpath: workspace.cwdRealpath,
    policyFingerprint: policy.policyFingerprint,
  };
}

function issueResumeCandidate(
  identity: SessionCatalogIdentity,
  target:
    | { sessionId: string }
    | { threadId: string; threadCwdRealpath?: string },
): string {
  pruneResumeCandidates();
  let nonce = randomUUID().slice(0, 12);
  while (resumeCandidates.has(nonce)) nonce = randomUUID().slice(0, 12);
  resumeCandidates.set(nonce, {
    scopeId: identity.scopeId,
    agentId: identity.agentId,
    cwdRealpath: identity.cwdRealpath,
    policyFingerprint: identity.policyFingerprint,
    ...target,
    expiresAt: Date.now() + RESUME_CANDIDATE_TTL_MS,
  });
  return nonce;
}

function consumeResumeCandidate(
  nonce: string,
  identity: SessionCatalogIdentity,
): ResumeCandidate | undefined {
  pruneResumeCandidates();
  const candidate = resumeCandidates.get(nonce);
  if (!candidate) return undefined;
  resumeCandidates.delete(nonce);
  if (
    candidate.scopeId !== identity.scopeId ||
    candidate.agentId !== identity.agentId ||
    candidate.cwdRealpath !== identity.cwdRealpath ||
    candidate.policyFingerprint !== identity.policyFingerprint ||
    (identity.agentId === 'claude' && !candidate.sessionId) ||
    (identity.agentId === 'codex' && !candidate.threadId)
  ) {
    return undefined;
  }
  return candidate;
}

function pruneResumeCandidates(now = Date.now()): void {
  for (const [nonce, candidate] of resumeCandidates.entries()) {
    if (candidate.expiresAt <= now) resumeCandidates.delete(nonce);
  }
}

async function listClaudeResumeHistory(
  ctx: CommandContext,
  cwd: string,
  limit: number,
): Promise<SessionSummary[]> {
  const provider = ctx.claudeHistoryProvider ?? listRecentSessions;
  return provider(cwd, limit);
}

async function listCodexResumeHistory(
  ctx: CommandContext,
  cwd: string,
  limit: number,
  options: { allCwds?: boolean } = {},
): Promise<CodexThreadHistoryEntry[]> {
  const codex = ctx.controls.profileConfig.codex;
  const binary = codex?.binaryPath;
  if (!binary) return [];

  const provider = ctx.codexHistoryProvider ?? listCodexThreadHistory;
  try {
    return await provider({
      binary,
      ...(options.allCwds ? {} : { cwd }),
      limit,
      profileStateDir: commandProfilePaths(ctx).profileDir,
      ...(codex.codexHome ? { codexHome: codex.codexHome } : {}),
      ...(codex.inheritCodexHome !== undefined
        ? { inheritCodexHome: codex.inheritCodexHome }
        : {}),
    });
  } catch (err) {
    log.warn('session', 'codex-history-failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

function effectiveWorkspaceCwd(ctx: CommandContext): string | undefined {
  return (
    ctx.projectRoute?.project.cwdRealpath ??
    ctx.workspaces.cwdFor(ctx.scope) ??
    ctx.controls.profileConfig.workspaces.default
  );
}

function selectedResumeCwd(ctx: CommandContext): string | undefined {
  return effectiveWorkspaceCwd(ctx);
}

/** 创建当前 profile 专用的 Codex 原生管理客户端。 */
async function createNativeCommandClient(
  ctx: CommandContext,
  cwd: string,
): Promise<NativeCommandClient | undefined> {
  return (await ctx.agent.createNativeCommandClient?.({
    cwd,
    sandbox: commandSandbox(ctx),
  })) ?? undefined;
}

/** 根据项目角色选择管理 thread 的沙箱级别，避免 `/clear` 越权创建可写 thread。 */
function commandSandbox(ctx: CommandContext): SandboxMode {
  if (
    ctx.projectRoute?.role === 'planner' ||
    ctx.projectRoute?.role === 'reviewer' ||
    (ctx.projectRoute?.role === 'implementer' &&
      ctx.projectRoute.project.implementerWrite === false)
  ) {
    return 'read-only';
  }
  return ctx.controls.profileConfig.sandbox.defaultMode;
}

/** 读取当前 scope 正在使用的 Codex thread ID。 */
function currentCodexThread(ctx: CommandContext): string | undefined {
  if (ctx.projectRoute && ctx.projectStore) {
    return ctx.projectStore.roleThread(ctx.projectRoute.project.id, ctx.projectRoute.role)?.threadId;
  }
  if (!ctx.sessionCatalog || !ctx.sessionCatalogIdentity) return undefined;
  return ctx.sessionCatalog.activeFor(ctx.sessionCatalogIdentity)?.threadId;
}

/**
 * 读取当前 scope 保存的 Codex 模型覆盖。
 *
 * @param ctx 当前消息的命令上下文。
 * @returns 当前模型覆盖；明确跟随默认时返回 `default`。
 */
function getCodexThreadModel(ctx: CommandContext): string | undefined {
  const model =
    ctx.projectRoute && ctx.projectStore
      ? ctx.projectStore.roleThread(ctx.projectRoute.project.id, ctx.projectRoute.role)?.model
      : ctx.sessionCatalog && ctx.sessionCatalogIdentity
        ? ctx.sessionCatalog.activeFor(ctx.sessionCatalogIdentity)?.threadModel
        : undefined;
  return model === null ? DEFAULT_MODEL : model;
}

/**
 * 读取当前 scope 保存的 Codex 推理强度覆盖。
 *
 * @param ctx 当前消息的命令上下文。
 * @returns 当前推理强度覆盖；明确跟随模型默认时返回 undefined。
 */
function getCodexThreadReasoningEffort(ctx: CommandContext): string | undefined {
  const effort =
    ctx.projectRoute && ctx.projectStore
      ? ctx.projectStore.roleThread(ctx.projectRoute.project.id, ctx.projectRoute.role)?.reasoningEffort
      : ctx.sessionCatalog && ctx.sessionCatalogIdentity
        ? ctx.sessionCatalog.activeFor(ctx.sessionCatalogIdentity)?.threadReasoningEffort
        : undefined;
  return effort === null ? undefined : effort;
}

/**
 * 构造替换失效 thread 时需要写入新 thread 的完整设置。
 *
 * @param currentModel 当前目录中保存的模型覆盖。
 * @param requestedSettings 本次 `/model` 命令请求的设置。
 * @returns 创建新 thread 时应使用的模型和推理强度设置。
 */
function buildReplacementThreadSettings(
  currentModel: string | undefined,
  requestedSettings: NativeThreadSettingsUpdate,
): NativeThreadSettingsUpdate {
  return {
    ...(currentModel === DEFAULT_MODEL ? { model: null } : {}),
    ...(currentModel && currentModel !== DEFAULT_MODEL ? { model: currentModel } : {}),
    ...requestedSettings,
  };
}

/**
 * 用新建的 Codex thread 替换当前 scope 保存的不可恢复 thread。
 *
 * @param ctx 当前消息的命令上下文。
 * @param threadId 已创建并可继续使用的新 Codex thread ID。
 * @returns 无返回值；状态写入由各存储实现异步排队。
 */
function replaceCurrentCodexThread(ctx: CommandContext, threadId: string): void {
  if (ctx.projectRoute && ctx.projectStore) {
    ctx.projectStore.setRoleThread(
      ctx.projectRoute.project.id,
      ctx.projectRoute.role,
      threadId,
    );
  }
  if (ctx.sessionCatalog && ctx.sessionCatalogIdentity) {
    ctx.sessionCatalog.archiveActive(ctx.sessionCatalogIdentity);
    ctx.sessionCatalog.upsertActive({
      scopeId: ctx.sessionCatalogIdentity.scopeId,
      agentId: 'codex',
      cwdRealpath: ctx.sessionCatalogIdentity.cwdRealpath,
      policyFingerprint: ctx.sessionCatalogIdentity.policyFingerprint,
      threadId,
    });
  }
}

/**
 * 持久化当前 scope 的 Codex 模型和推理强度覆盖。
 *
 * @param ctx 当前消息的命令上下文。
 * @param settings 需要更新的模型和推理强度字段。
 * @returns 无返回值；具体存储会异步排队写盘。
 */
function persistCodexThreadSettings(
  ctx: CommandContext,
  settings: { model?: string | null; reasoningEffort?: string | null },
): void {
  if (ctx.projectRoute && ctx.projectStore) {
    if (Object.prototype.hasOwnProperty.call(settings, 'model')) {
      ctx.projectStore.setRoleModel(
        ctx.projectRoute.project.id,
        ctx.projectRoute.role,
        settings.model ?? null,
      );
    }
    if (Object.prototype.hasOwnProperty.call(settings, 'reasoningEffort')) {
      ctx.projectStore.setRoleReasoningEffort(
        ctx.projectRoute.project.id,
        ctx.projectRoute.role,
        settings.reasoningEffort ?? null,
      );
    }
  }
  if (ctx.sessionCatalog && ctx.sessionCatalogIdentity) {
    if (Object.prototype.hasOwnProperty.call(settings, 'model')) {
      ctx.sessionCatalog.setThreadModel(ctx.sessionCatalogIdentity, settings.model ?? null);
    }
    if (Object.prototype.hasOwnProperty.call(settings, 'reasoningEffort')) {
      ctx.sessionCatalog.setThreadReasoningEffort(
        ctx.sessionCatalogIdentity,
        settings.reasoningEffort ?? null,
      );
    }
  }
}

/**
 * 将 Codex 推理强度选项格式化为适合飞书消息的文本。
 *
 * @param options Codex 返回的推理强度选项。
 * @returns 适合展示的强度列表文本。
 */
function formatReasoningEfforts(options: NativeReasoningEffortOption[] | undefined): string {
  if (!options?.length) return '未返回可用强度';
  return options.map((option) => `\`${option.reasoningEffort}\``).join('、');
}

/**
 * 发送新的 Codex 模型卡片，或在卡片操作后原地刷新当前卡片。
 *
 * @param ctx 当前消息的命令上下文。
 * @param models Codex 返回的模型列表。
 * @param notice 卡片顶部展示的可选结果或提示文案。
 * @returns 卡片已发送或更新后的异步 Promise。
 */
async function showCodexModelCard(
  ctx: CommandContext,
  models: NativeModelSummary[],
  notice?: string,
): Promise<void> {
  // 飞书表单提交后会短暂锁住卡片；立即更新可能被客户端回滚。
  if (ctx.fromCardAction && ctx.formValue !== undefined) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
  }
  const savedModel = getCodexThreadModel(ctx);
  const threadEffort = getCodexThreadReasoningEffort(ctx);
  const hasThread = Boolean(currentCodexThread(ctx));
  const cwd = effectiveWorkspaceCwd(ctx);
  const workspace = cwd ? await resolveWorkingDirectory(cwd) : undefined;
  const directoryDefault = workspace?.ok
    ? ctx.sessionCatalog?.getDirectoryModelSelection(workspace.cwdRealpath)
    : undefined;
  const concreteDirectoryDefault =
    directoryDefault && !('followGlobal' in directoryDefault)
      ? directoryDefault
      : undefined;
  const globalDefault = ctx.sessionCatalog?.getLastModelSelection();
  const profileModel = resolveModelArg(
    ctx.controls.profileConfig.agentKind,
    ctx.controls.profileConfig.preferences.model,
  );
  const fallbackSelection = concreteDirectoryDefault ?? globalDefault;
  // thread 还没建立时展示“上一次 /model 的选择”，让用户知道下一条任务
  // 实际会用哪个模型；已有 thread 则展示当前 thread 或 profile 的设置。
  const selectedModel =
    savedModel !== undefined
      ? savedModel
      : hasThread
        ? profileModel ?? DEFAULT_MODEL
        : fallbackSelection
          ? fallbackSelection.model ?? DEFAULT_MODEL
          : profileModel ?? DEFAULT_MODEL;
  const currentNativeModel = models.find((model) =>
    selectedModel === DEFAULT_MODEL
      ? model.isDefault
      : model.id === selectedModel || model.model === selectedModel,
  );
  const currentModel = currentNativeModel?.id ?? selectedModel;
  const currentReasoningEffort =
    threadEffort ??
    (!hasThread ? fallbackSelection?.reasoningEffort ?? undefined : undefined) ??
    currentNativeModel?.defaultReasoningEffort ??
    '模型默认';
  const globalDefaultLabel = globalDefault
    ? formatModelSelectionLabel(globalDefault, models)
    : profileModel
      ? `${profileModel} · 模型默认`
      : '未设置（Codex 默认）';
  const directoryDefaultLabel =
    !directoryDefault || 'followGlobal' in directoryDefault
      ? '跟随全局'
      : formatModelSelectionLabel(directoryDefault, models);
  const card = codexModelCard({
    models,
    currentModel,
    currentReasoningEffort,
    globalDefaultLabel,
    directoryDefaultLabel,
    initialScope: hasThread ? 'thread' : 'directory',
    ...(notice ? { notice } : {}),
  });

  if (ctx.fromCardAction) {
    try {
      await updateManagedCard(ctx.channel, ctx.msg.messageId, card);
      return;
    } catch (err) {
      log.warn('command', 'model-card-update-fallback', { err: String(err) });
    }
  }

  try {
    await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx));
  } catch (err) {
    log.fail('command', err, { step: 'model-card-send' });
    reportMetric('command_fail', 1, { step: 'model-card-send' });
    // 卡片实体创建失败时退化为文字列表，保证 /model 至少能看到可选模型。
    await reply(ctx, formatCodexModelFallback(models, notice));
  }
}

/** 将 Codex 模型目录渲染为纯文本，作为卡片发送失败时的兜底。 */
function formatCodexModelFallback(
  models: NativeModelSummary[],
  notice?: string,
): string {
  const visible = models.filter((model) => !model.hidden);
  const lines = [notice ?? '模型卡片发送失败，已改为文字列表：', ''];
  if (visible.length === 0) {
    lines.push('Codex 当前没有返回可选择的模型。');
    return lines.join('\n');
  }
  visible.forEach((model, index) => {
    const efforts = (model.supportedReasoningEfforts ?? []).map(
      (effort) => `\`${effort.reasoningEffort}\``,
    );
    lines.push(
      `${index + 1}. **${model.displayName ?? model.id}**（\`${model.id}\`）${model.isDefault ? ' · 默认' : ''}`,
    );
    lines.push(`   强度：${efforts.length > 0 ? efforts.join('、') : '模型默认'}`);
  });
  lines.push('', '切换：`/model <模型 ID> <推理强度>`；恢复默认：`/model default`');
  return lines.join('\n');
}

/** 将 Codex goal 格式化为适合飞书消息的文本。 */
function formatCodexGoal(objective: string, status: string): string {
  return `目标：${objective}\n状态：\`${status}\``;
}

function runtimeAccessStatus(
  profileConfig: ProfileConfig,
): { label: string; value: string } {
  if (profileConfig.agentKind === 'claude') {
    return {
      label: 'permission',
      value: accessToClaudePermissionMode(
        profileConfig.permissions.defaultAccess,
        profileConfig.permissions,
      ),
    };
  }
  return {
    label: 'sandbox',
    value: `${profileConfig.sandbox.defaultMode}/${profileConfig.sandbox.maxMode}`,
  };
}

async function larkCliStatus(ctx: CommandContext): Promise<'app' | 'user-ready' | 'user-missing' | 'check-failed'> {
  const appPaths = commandProfilePaths(ctx);
  try {
    const raw = JSON.parse(await readFile(appPaths.larkCliTargetConfigFile, 'utf8')) as {
      apps?: Array<{
        appId?: string;
        brand?: string;
        defaultAs?: string;
        strictMode?: string;
        users?: unknown;
      }>;
    };
    const app = raw.apps?.find(
      (candidate) =>
        candidate.appId === ctx.controls.profileConfig.accounts.app.id &&
        candidate.brand === ctx.controls.profileConfig.accounts.app.tenant,
    );
    if (app?.defaultAs === 'auto' && app.strictMode === 'off' && hasStructuredLarkCliUserAuth(app.users)) {
      return 'user-ready';
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return 'check-failed';
  }
  if (
    ctx.controls.profileConfig.larkCli.identityPreset === 'user-default' &&
    canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok
  ) {
    return 'user-missing';
  }
  return 'app';
}

async function handleStatus(_args: string, ctx: CommandContext): Promise<void> {
  const cwd = effectiveWorkspaceCwd(ctx);
  const sess = ctx.sessions.getRaw(ctx.scope);
  const isCodex = ctx.controls.profileConfig.agentKind === 'codex';
  const catalogEntry =
    isCodex && ctx.sessionCatalog && ctx.sessionCatalogIdentity
      ? ctx.sessionCatalog.activeFor(ctx.sessionCatalogIdentity)
      : undefined;
  const card = statusCard({
    profileName: ctx.controls.profile,
    cwd,
    sessionId: isCodex ? catalogEntry?.threadId : sess?.sessionId,
    emptySessionText: isCodex ? '(未建立)' : undefined,
    sessionStale: !isCodex && Boolean(cwd && sess && sess.cwd !== cwd),
    agentName: ctx.agent.displayName,
    runtimeAccess: runtimeAccessStatus(ctx.controls.profileConfig),
    larkCliStatus: await larkCliStatus(ctx),
    activeRun: Boolean(ctx.activeRuns.get(ctx.scope)),
    activeScopes: ctx.activeRuns.scopes().filter((scope) => !scope.startsWith('comment:')),
    activeCommentScopes: ctx.activeRuns.scopes().filter((scope) => scope.startsWith('comment:')),
    queue: ctx.processPool?.snapshot(),
    ownerState: formatOwnerState(ctx),
    scope: ctx.scope,
    chatMode: ctx.chatMode,
  });
  await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
}

function formatOwnerState(ctx: CommandContext): string {
  const state = ctx.controls.ownerRefreshState;
  const owner = ctx.controls.botOwnerId ? 'present' : 'missing';
  const refreshed = ctx.controls.ownerRefreshedAt
    ? ` refreshed=${new Date(ctx.controls.ownerRefreshedAt).toISOString()}`
    : '';
  return `${state} owner=${owner}${refreshed}`;
}

async function handleStop(args: string, ctx: CommandContext): Promise<void> {
  const targetScope = args.trim();
  if (targetScope && !canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok) {
    await reply(ctx, '❌ 指定 scope 停止任务仅管理员可用。');
    return;
  }
  const scope = targetScope || ctx.scope;
  const ok = ctx.activeRuns.interrupt(scope);
  log.info('command', 'stop', {
    scope,
    targeted: Boolean(targetScope),
    interrupted: ok,
  });
  if (targetScope) {
    await reply(
      ctx,
      ok
        ? `已请求停止 \`${scope}\`。`
        : `未找到正在运行的任务：\`${scope}\`。`,
    );
  }
  // No reply for the current IM scope: if there was a run, its in-flight
  // render loop will mark the card as interrupted and re-render.
}

async function handleTimeout(args: string, ctx: CommandContext): Promise<void> {
  const trimmed = args.trim().toLowerCase();
  const parsed = parseTimeoutTarget(trimmed, ctx.scope);
  if (
    parsed.targeted &&
    !canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok
  ) {
    await reply(ctx, '❌ 指定 scope 设置 timeout 仅管理员可用。');
    return;
  }
  const scope = parsed.scope;
  const value = parsed.value;
  const globalMs = getRunIdleTimeoutMs(ctx.controls.cfg);
  const globalMinutes = globalMs ? Math.round(globalMs / 60_000) : 0;
  const formatGlobal = (): string =>
    globalMinutes > 0 ? `${globalMinutes} 分钟` : '未启用';

  // /timeout — show effective value + source
  if (!value) {
    const scopeMinutes = ctx.sessions.getIdleTimeoutMinutes(scope);
    const usage =
      '\n\n用法:\n- `/timeout 15` 当前 session 设 15 分钟\n- `/timeout off` 当前 session 关闭探活\n- `/timeout default` 清除 session 覆盖,回退全局\n- `/timeout comment:<scopeHash> 15` 管理员设置 comment scope\n\n_注:`/new` 会清掉当前 session 的覆盖,回到全局_';
    const scopeLabel = parsed.targeted ? ` (${scope})` : '';
    if (scopeMinutes !== undefined) {
      const effective =
        scopeMinutes > 0 ? `${scopeMinutes} 分钟` : '已关闭（当前 session）';
      await reply(ctx, `⏱ 当前 session${scopeLabel} 探活:${effective}\n全局默认:${formatGlobal()}${usage}`);
      return;
    }
    await reply(ctx, `⏱ 当前 session${scopeLabel} 探活:跟随全局(${formatGlobal()})${usage}`);
    return;
  }

  if (value === 'default') {
    const cleared = ctx.sessions.clearIdleTimeoutOverride(scope);
    log.info('command', 'timeout-clear', { scope, cleared, targeted: parsed.targeted });
    await reply(
      ctx,
      cleared
        ? `✅ 已清除 session 覆盖,回退到全局(${formatGlobal()})。`
        : `当前 session 本来就没设过覆盖,跟随全局(${formatGlobal()})。`,
    );
    return;
  }

  if (value === 'off' || value === '0') {
    ctx.sessions.setIdleTimeoutMinutes(scope, 0);
    log.info('command', 'timeout-off', { scope, targeted: parsed.targeted });
    await reply(ctx, '✅ 已关闭当前 session 的探活。');
    return;
  }

  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1 || n > 120) {
    await reply(ctx, '❌ 用法:`/timeout <1-120>` / `/timeout off` / `/timeout default`');
    return;
  }
  ctx.sessions.setIdleTimeoutMinutes(scope, n);
  log.info('command', 'timeout-set', { scope, minutes: n, targeted: parsed.targeted });
  await reply(ctx, `✅ 当前 session 探活已设为 ${n} 分钟。`);
}

function parseTimeoutTarget(input: string, currentScope: string): {
  scope: string;
  value: string;
  targeted: boolean;
} {
  const parts = input.split(/\s+/).filter(Boolean);
  const first = parts[0] ?? '';
  if (first.startsWith('comment:')) {
    return {
      scope: first,
      value: parts.slice(1).join(' '),
      targeted: true,
    };
  }
  return {
    scope: currentScope,
    value: input,
    targeted: false,
  };
}

async function handlePs(_args: string, ctx: CommandContext): Promise<void> {
  const live = readAndPrune();
  log.info('command', 'ps', { count: live.length });
  if (live.length === 0) {
    await reply(ctx, '当前没有 bot 在运行(理论上不可能,你正在跟其中之一对话…)');
    return;
  }

  const rows: string[] = [
    '| # | ID | Bot | 启动 |',
    '|---|---|---|---|',
  ];
  for (const [idx, e] of live.entries()) {
    const ago = formatAgo(Date.now() - new Date(e.startedAt).getTime());
    const me = e.id === ctx.controls.processId ? ' ← 当前正在回复' : '';
    const bot = e.botName ? `${e.botName} (\`${e.appId}\`)` : `\`${e.appId}\``;
    rows.push(`| ${idx + 1} | \`${e.id}\`${me} | ${bot} | ${ago} |`);
  }
  const body = [
    `🧭 **当前有 ${live.length} 个 bot 在运行**`,
    '',
    rows.join('\n'),
    '',
    '用 `/exit <id|#>` 关掉某一个;`/exit ' + ctx.controls.processId + '` 关掉正在回复你的这个 bot。',
  ].join('\n');
  await reply(ctx, body);
}

async function handleExit(args: string, ctx: CommandContext): Promise<void> {
  const target = args.trim();
  if (!target) {
    await reply(
      ctx,
      '用法:`/exit <id|#>` —— `id` 是 `/ps` 显示的短 id,`#` 是序号。\n' +
        `当前正在回复你的是 \`${ctx.controls.processId}\`。`,
    );
    return;
  }
  const entry = resolveTarget(target);
  if (!entry) {
    await reply(ctx, `❌ 没找到匹配的 bot:\`${target}\`。发 \`/ps\` 看可选目标。`);
    return;
  }

  // Targeting ourselves — graceful disconnect + process.exit(0) via controls.
  if (entry.id === ctx.controls.processId) {
    log.info('command', 'exit-self', { id: entry.id });
    await reply(ctx, `👋 即将关闭当前 bot \`${entry.id}\`,再见。`);
    // Detach to give the reply send a chance to complete before we tear
    // down. controls.exit() awaits disconnect then process.exit().
    void (async () => {
      await new Promise((r) => setTimeout(r, 300));
      await ctx.controls.exit().catch(() => {});
    })();
    return;
  }

  // Targeting another process — SIGTERM and report back. We can't easily
  // wait for it to die without blocking the command handler; trust the
  // target's own signal handler to unregister + exit.
  log.info('command', 'exit-other', { id: entry.id, pid: entry.pid });
  try {
    process.kill(entry.pid, 'SIGTERM');
  } catch (err) {
    await reply(ctx, `❌ 关掉 bot \`${entry.id}\` 失败:${(err as Error).message}`);
    return;
  }
  // Brief grace before reporting.
  await new Promise((r) => setTimeout(r, 500));
  const stillAlive = isAlive(entry.pid);
  if (stillAlive) {
    await reply(
      ctx,
      `📨 已请求关闭 \`${entry.id}\`,但还在收尾。再发 \`/ps\` 复查一下。`,
    );
  } else {
    await reply(ctx, `✓ 已关闭 bot \`${entry.id}\`。`);
  }
}

function formatAgo(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s 前`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m 前`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h 前`;
  return `${Math.floor(ms / 86_400_000)}d 前`;
}

async function handleReconnect(args: string, ctx: CommandContext): Promise<void> {
  const wait = args.trim().split(/\s+/).filter(Boolean).includes('--wait');
  log.info('command', 'reconnect', { wait });
  await reply(ctx, wait ? '⏳ 将在当前运行结束后重连…' : '⏳ 正在停止当前运行并重连…');
  let resumeNewRuns: (() => void) | undefined;
  try {
    resumeNewRuns = ctx.activeRuns.pauseNewRuns('reconnect-in-progress');
    if (wait) {
      await ctx.activeRuns.waitForAll();
    } else {
      await ctx.activeRuns.stopAll();
    }
    await ctx.controls.restart({ wait });
    log.info('command', 'reconnect-ok');
  } catch (err) {
    log.fail('command', err, { step: 'reconnect' });
    reportMetric('command_fail', 1, { step: 'reconnect' });
    await reply(ctx, `❌ 重连失败:${err instanceof Error ? err.message : String(err)}`);
  } finally {
    resumeNewRuns?.();
  }
}

const DOCTOR_ECHO_PROMPT =
  'Bridge doctor agent echo check. Do not inspect files, do not use history, and reply exactly: OK';
const DOCTOR_RATE_LIMIT_MS = 30_000;
const doctorInFlightProfiles = new Set<string>();
const doctorLastByOperator = new Map<string, number>();

async function handleDoctor(args: string, ctx: CommandContext): Promise<void> {
  log.info('command', 'doctor', {
    hasDescription: args.trim().length > 0,
    chatMode: ctx.chatMode,
  });

  const rateKey = `${ctx.controls.profile}:${ctx.controls.configPath}:${ctx.msg.senderId}`;
  const now = Date.now();
  const last = doctorLastByOperator.get(rateKey);
  if (last !== undefined && now - last < DOCTOR_RATE_LIMIT_MS) {
    await reply(ctx, 'doctor rate limited: 同一用户 30 秒内只能触发一次。');
    return;
  }

  const requestedCwd = effectiveWorkspaceCwd(ctx);
  if (!requestedCwd) {
    await reply(
      ctx,
      buildDoctorReport(ctx, {
        workspaceCheck:
          '未设置工作目录。先用 `/cd <path>` 或 `/ws use <name>` 选择工作目录后再运行 agent echo check。',
        echoCheck: 'skipped',
      }),
    );
    return;
  }

  const workspace = await resolveWorkingDirectory(requestedCwd);
  if (!workspace.ok) {
    await reply(
      ctx,
      buildDoctorReport(ctx, {
        workspaceCheck: `${workspace.userVisible} 工作目录不可用时只执行 self-check，不启动 agent。`,
        echoCheck: 'skipped',
      }),
    );
    return;
  }

  if (!ctx.runExecutor) {
    await reply(
      ctx,
      buildDoctorReport(ctx, {
        workspaceCheck: `ok (${workspace.cwdRealpath})`,
        echoCheck: 'run executor unavailable',
      }),
    );
    return;
  }

  const profileKey = ctx.controls.profile;
  if (doctorInFlightProfiles.has(profileKey)) {
    await reply(ctx, 'doctor in-flight: 当前 profile 已有诊断运行中。');
    return;
  }
  doctorLastByOperator.set(rateKey, now);

  const capability =
    ctx.controls.profileConfig.agentKind === 'codex'
      ? codexCapability(ctx.controls.profileConfig)
      : claudeCapability(ctx.controls.profileConfig);
  const policy = evaluateRunPolicy({
    scope: {
      source: 'im',
      chatId: ctx.msg.chatId,
      actorId: ctx.msg.senderId,
      ...(ctx.msg.threadId ? { threadId: ctx.msg.threadId } : {}),
    },
    attachments: [],
    prompt: DOCTOR_ECHO_PROMPT,
    requestedCwd,
    cwdRealpath: workspace.cwdRealpath,
    access: canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId),
    capability,
    profileConfig: ctx.controls.profileConfig,
    now,
    ttlMs: 60_000,
  });
  if (!policy.ok) {
    await reply(
      ctx,
      buildDoctorReport(ctx, {
        workspaceCheck: `ok (${workspace.cwdRealpath})`,
        echoCheck: policy.rejectReason.userVisible,
      }),
    );
    return;
  }
  const runtimeAccess = runtimeAccessStatus(ctx.controls.profileConfig);
  const doctorReport = (echoCheck: string): string =>
    buildDoctorReport(ctx, {
      workspaceCheck: `ok (${workspace.cwdRealpath})`,
      policyCheck:
        runtimeAccess.label === 'sandbox'
          ? `ok sandbox=${policy.sandbox}`
          : `ok ${runtimeAccess.label}=${policy.permissionMode}`,
      echoCheck,
    });

  // In group / topic chats other members would see the result card. Ack
  // in-channel, deliver the actual analysis privately to the operator's
  // open_id (Lark auto-opens the p2p chat with the bot).
  const isP2p = ctx.chatMode === 'p2p';
  if (!isP2p) {
    await reply(ctx, '🔍 已收到诊断请求，分析结果将私信发给你。');
  }

  doctorInFlightProfiles.add(profileKey);
  let execution: Awaited<ReturnType<RunExecutor['submit']>>;
  try {
    execution = await ctx.runExecutor.submit({
      scopeId: `${ctx.scope}:doctor`,
      policy,
      nowait: true,
      stopGraceMs: getAgentStopGraceMs(ctx.controls.cfg),
      observability: {
        profile: ctx.controls.profile,
        agent: capability.agentId,
        source: 'doctor',
        stage: 'agent-probe',
      },
    });
  } catch (err) {
    doctorInFlightProfiles.delete(profileKey);
    if (err instanceof RunRejected && err.code === 'pool-full') {
      await reply(ctx, doctorReport('pool-full'));
      return;
    }
    log.fail('command', err, { step: 'doctor.submit' });
    reportMetric('command_fail', 1, { step: 'doctor.submit' });
    await reply(ctx, doctorReport('failed'));
    return;
  }

  try {
    if (isP2p) {
      // Streaming card path — operator is the only viewer in p2p.
      await ctx.channel.stream(
        ctx.msg.chatId,
        {
          card: {
            initial: renderCard(withDoctorReport(initialState, doctorReport('pending'))),
            producer: async (ctrl) => {
              let state: RunState = initialState;
              let echoText = '';
              const echoStatus = (): string => formatDoctorEchoStatus(echoText, state);
              const flush = (): Promise<void> =>
                ctrl.update(renderCard(withDoctorReport(state, doctorReport(echoStatus()))));
              for await (const evt of execution.subscribe()) {
                if (execution.handle.interrupted) break;
                // /doctor runs are session-less: skip 'system' so we don't
                // persist a doctor's sessionId over the user's real session.
                if (evt.type === 'system') continue;
                if (evt.type === 'usage') {
                  continue;
                }
                if (evt.type === 'text') echoText += evt.delta;
                if (evt.type === 'final_text') echoText = evt.content;
                state = reduce(state, evt);
                await flush();
                // Don't wait for stdout to close — some claude versions hang
                // briefly post-result, which would leave the for-await stuck.
                if (state.terminal !== 'running') break;
              }
              state = execution.handle.interrupted ? markInterrupted(state) : finalizeIfRunning(state);
              await flush();
            },
          },
        },
        { replyTo: ctx.msg.messageId },
      );
    } else {
      // Group / topic: buffer to completion, then DM the final card to the
      // operator. No live streaming — the group should see nothing past the
      // ack reply above.
      let state: RunState = initialState;
      let echoText = '';
      for await (const evt of execution.subscribe()) {
        if (execution.handle.interrupted) break;
        if (evt.type === 'system') continue;
        if (evt.type === 'usage') {
          continue;
        }
        if (evt.type === 'text') echoText += evt.delta;
        if (evt.type === 'final_text') echoText = evt.content;
        state = reduce(state, evt);
        if (state.terminal !== 'running') break;
      }
      state = execution.handle.interrupted ? markInterrupted(state) : finalizeIfRunning(state);
      // Send a one-shot interactive card by open_id. Lark routes it to the
      // user's p2p chat with the bot (auto-creates it if needed); other
      // group members never see this payload.
      await ctx.channel.send(ctx.msg.senderId, {
        card: renderCard(
          withDoctorReport(state, doctorReport(formatDoctorEchoStatus(echoText, state))),
        ),
      });
    }
  } catch (err) {
    log.fail('command', err, { step: 'doctor' });
    reportMetric('command_fail', 1, { step: 'doctor' });
  } finally {
    doctorInFlightProfiles.delete(profileKey);
  }
}

function buildDoctorReport(
  ctx: CommandContext,
  opts: {
    workspaceCheck?: string;
    policyCheck?: string;
    echoCheck?: string;
  } = {},
): string {
  const queue = ctx.processPool?.snapshot();
  const queueLine = queue
    ? `${queue.active}/${queue.cap} active, ${queue.waiting} waiting`
    : 'unknown';
  const cwd = effectiveWorkspaceCwd(ctx);
  const runtimeAccess = runtimeAccessStatus(ctx.controls.profileConfig);
  const access =
    ctx.msg.chatType === 'p2p'
      ? canUseDm(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId)
      : canUseGroup(
          ctx.controls.profileConfig,
          ctx.controls,
          ctx.msg.chatId,
          ctx.msg.senderId,
        );
  return [
    'self-check: ok',
    `profile: ${ctx.controls.profile}`,
    `agent: ${ctx.agent.displayName} (${ctx.controls.profileConfig.agentKind})`,
    `workspace: ${cwd ?? '(未设置)'}`,
    `workspace default: ${ctx.controls.profileConfig.workspaces.default ? 'set' : 'missing'}`,
    `${runtimeAccess.label}: ${runtimeAccess.value}`,
    `access: ${access.ok ? 'ok' : 'denied'} (${access.reason})`,
    `owner API: ${formatOwnerState(ctx)}`,
    `queue: ${queueLine}`,
    `run executor: ${ctx.runExecutor ? 'available' : 'unavailable'}`,
    ...(opts.workspaceCheck ? [`workspace check: ${opts.workspaceCheck}`] : []),
    ...(opts.policyCheck ? [`policy check: ${opts.policyCheck}`] : []),
    ...(opts.echoCheck ? [`agent echo check: ${opts.echoCheck}`] : []),
  ].join('\n');
}

function withDoctorReport(state: RunState, report: string): RunState {
  return {
    ...state,
    blocks: [{ kind: 'text', content: report, streaming: false }, ...state.blocks],
  };
}

function formatDoctorEchoStatus(echoText: string, state: RunState): string {
  const trimmed = echoText.trim();
  if (trimmed) return trimmed.length > 80 ? `${trimmed.slice(0, 80)}…` : trimmed;
  if (state.terminal === 'running') return 'pending';
  if (state.terminal === 'done') return 'empty';
  return state.terminal;
}

async function handleHelp(_args: string, ctx: CommandContext): Promise<void> {
  const card = helpCard(ctx.agent.displayName, {
    codex: ctx.controls.profileConfig.agentKind === 'codex',
  });
  await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
}

// ─── /account ─────────────────────────────────────────────────────────────

async function handleAccount(args: string, ctx: CommandContext): Promise<void> {
  const sub = args.trim().split(/\s+/)[0] ?? '';
  switch (sub) {
    case '':
      return showCurrent(ctx);
    case 'change':
      return showForm(ctx);
    case 'submit':
      return submitAccount(ctx);
    case 'cancel':
      return cancelAccount(ctx);
    default:
      await reply(ctx, '用法：`/account` 或 `/account change`');
  }
}

async function showCurrent(ctx: CommandContext): Promise<void> {
  // Current-status card has only a [更换凭据] button — never updated in-place,
  // so an inline card is sufficient (and avoids creating a managed card we'd
  // never re-touch).
  const card = accountCurrentCard({
    appId: ctx.controls.cfg.accounts.app.id,
    botName: ctx.channel.botIdentity?.name,
    tenant: ctx.controls.cfg.accounts.app.tenant,
  });
  await ctx.channel.send(ctx.msg.chatId, { card }, commandReplyOptions(ctx));
}

async function showForm(ctx: CommandContext): Promise<void> {
  const card = accountFormCard({ initialTenant: ctx.controls.cfg.accounts.app.tenant });
  if (ctx.fromCardAction) {
    await recallMessage(ctx, ctx.msg.messageId);
  }
  await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx));
}

async function cancelAccount(ctx: CommandContext): Promise<void> {
  // Cancel = remove the form card. No follow-up message.
  if (ctx.fromCardAction) await recallMessage(ctx, ctx.msg.messageId);
}

// Lark's client holds a local "form just submitted" state for a short
// window after the click that overrides any cardkit.card.update we issue.
// We always wait at least this long before flipping the form card to its
// terminal (success/failure) state. Empirically ~1s is enough; less than
// that and the update gets reverted to the form's pre-submit state.
const FORM_SETTLE_MS = 1000;

async function submitAccount(ctx: CommandContext): Promise<void> {
  const fv = ctx.formValue ?? {};
  const appId = String(fv.app_id ?? '').trim();
  const appSecret = String(fv.app_secret ?? '').trim();
  const tenant = (fv.tenant === 'lark' ? 'lark' : 'feishu') as TenantBrand;

  const formMsgId = ctx.msg.messageId;
  const channel = ctx.channel;
  const restart = ctx.controls.restart;
  const retryReplyOptions = commandReplyOptions(ctx);

  // CRITICAL: detach the work from the cardAction handler. Lark's client
  // keeps the form locked while the handler is pending — if we await the
  // 2s settle window inline, the lock holds, and the moment we return the
  // client snaps the card back to its cached form state (overwriting any
  // update we made). Returning immediately lets the lock release; the
  // delayed updateManagedCard then sticks.
  const chatId = ctx.msg.chatId;
  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) {
        await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
      }
    };

    // Success path: in-place update. The card never accepts another submit
    // (success card has no form), so this is fine.
    const finishSuccess = async (card: object): Promise<void> => {
      await waitForSettle();
      await updateManagedCard(channel, formMsgId, card).catch((err) =>
        console.warn('[account] form update failed:', err),
      );
      forgetManagedCard(formMsgId);
    };

    // Failure path: leave the old form card as a static "❌ 校验失败" record
    // (in-place update to a non-form card so it stops responding to clicks),
    // then post a fresh managed form card below for retry. We can't reuse
    // the original card_id for the retry form because Lark's client locks
    // form interactions on it once submitted — even a re-rendered form on
    // the same card_id no longer fires cardActions.
    const finishFailure = async (errorMessage: string): Promise<void> => {
      await waitForSettle();
      await updateManagedCard(channel, formMsgId, accountFailureCard(errorMessage))
        .catch((err) => console.warn('[account] mark old form failed:', err));
      forgetManagedCard(formMsgId);
      // Don't prefill the secret on retry — pre-filled secrets can get
      // echoed back into the card payload and may persist in Lark's
      // server-side card cache. Keep appId prefilled (non-sensitive).
      const retry = accountFormCard({
        initialTenant: tenant,
        prefillAppId: appId,
      });
      await sendManagedCard(channel, chatId, retry, retryReplyOptions).catch((err) =>
        console.warn('[account] post retry form failed:', err),
      );
    };

    if (!appId || !appSecret) {
      await finishFailure('App ID 或 App Secret 为空');
      return;
    }

    const result = await validateAppCredentials(appId, appSecret, tenant);
    if (!result.ok) {
      await finishFailure(result.reason ?? 'unknown');
      return;
    }

    // Encrypted-at-rest path: store the plaintext secret in the AES keystore,
    // and write config.json with an exec-provider SecretRef instead of the
    // raw secret. lark-cli's `config bind --source lark-channel` reads the
    // same SecretRef and goes through the exec protocol to retrieve the
    // plaintext into its own OS keychain — no plaintext on disk.
    try {
      const appPaths = commandProfilePaths(ctx);
      const newCfg = await buildEncryptedAccountConfig(
        appId,
        tenant,
        ctx.controls.cfg.preferences,
        appPaths,
      );
      await saveAccountConfig(ctx, newCfg, appSecret);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await finishFailure(`保存凭据失败：${msg}`);
      return;
    }

    await finishSuccess(accountSuccessCard({ appId, botName: result.botName, tenant }));

    // Give the user 1.5s to read the success state before we tear down the
    // WS and reconnect with new credentials.
    setTimeout(() => {
      void restart().catch((err) => {
        console.error('[account] restart failed:', err);
        process.exit(1);
      });
    }, 1500);
  })();
}

async function recallMessage(ctx: CommandContext, messageId: string): Promise<void> {
  try {
    await ctx.channel.recallMessage(messageId);
  } catch (err) {
    console.warn('[recall failed]', err);
  }
}

// ────────────── /invite and /remove — access lists ──────────────

async function handleInvite(args: string, ctx: CommandContext): Promise<void> {
  const tokens = args.trim().split(/\s+/).filter(Boolean).map((token) => token.toLowerCase());

  if (tokens.includes('all') && tokens.includes('group')) {
    const list = new Set(ctx.controls.profileConfig.access.allowedChats);
    let knownChats = ctx.controls.knownChats ?? [];
    if (knownChats.length === 0) {
      knownChats = await fetchKnownChats(ctx.channel);
      ctx.controls.knownChats = knownChats;
    }
    let added = 0;
    let total = list.size;
    await saveAccessConfig(ctx, (current) => {
      list.clear();
      for (const chatId of current.allowedChats) list.add(chatId);
      added = 0;
      for (const chat of knownChats) {
        if (!list.has(chat.id)) {
          list.add(chat.id);
          added += 1;
        }
      }
      total = list.size;
      return {
        ...current,
        allowedChats: [...list],
      };
    });
    if (knownChats.length === 0) {
      await reply(ctx, '当前 bot 还不在任何群里，没有可加入的群。');
    } else {
      await reply(ctx, `✅ 已把 bot 所在的 ${added} 个群加入响应群名单（共 ${total} 个）。`);
    }
    return;
  }

  const kind = tokens.find((token) => /^(user|admin|group)$/.test(token)) as
    | 'user'
    | 'admin'
    | 'group'
    | undefined;
  if (!kind) {
    await reply(
      ctx,
      '用法：\n' +
        '• `/invite user @某人` — 加入允许私聊\n' +
        '• `/invite admin @某人` — 加入管理员\n' +
        '• `/invite group` — 把当前群加入响应群名单\n' +
        '• `/invite all group` — 把 bot 所在的所有群一键加入',
    );
    return;
  }

  if (kind === 'group') {
    if (ctx.chatMode === 'p2p') {
      await reply(ctx, '❌ `/invite group` 只能在群里发，在私聊里没有 chat_id 可以加。');
      return;
    }
    const chatId = ctx.msg.chatId;
    let already = false;
    await saveAccessConfig(ctx, (current) => {
      const list = new Set(current.allowedChats);
      already = list.has(chatId);
      if (!already) list.add(chatId);
      return {
        ...current,
        allowedChats: [...list],
      };
    });
    if (already) {
      await reply(ctx, '✅ 当前群已在白名单里，无需重复添加。');
      return;
    }
    await reply(ctx, `✅ 已把当前群（\`${chatId}\`）加入响应群名单。`);
    return;
  }

  const targets = mentionTargets(ctx);
  if (targets.length === 0) {
    await reply(
      ctx,
      `❌ 没检测到 @ 的用户。请像这样发：\`/invite ${kind} @某人\`（注意 @ 用户不是 @ bot）。`,
    );
    return;
  }

  const listKey = kind === 'user' ? 'allowedUsers' : 'admins';
  const added: string[] = [];
  const already: string[] = [];
  await saveAccessConfig(ctx, (current) => {
    const list = new Set(current[listKey]);
    added.length = 0;
    already.length = 0;
    for (const target of targets) {
      if (list.has(target.openId)) {
        already.push(target.name ?? target.openId);
      } else {
        list.add(target.openId);
        added.push(target.name ?? target.openId);
      }
    }
    return {
      ...current,
      [listKey]: [...list],
    };
  });
  const label = kind === 'user' ? '用户白名单' : '管理员';
  const parts: string[] = [];
  if (added.length > 0) parts.push(`✅ 已把 ${added.join('、')} 加入${label}。`);
  if (already.length > 0) parts.push(`_${already.join('、')} 已经在${label}里，跳过。_`);
  await reply(ctx, parts.join('\n'));
}

async function handleRemove(args: string, ctx: CommandContext): Promise<void> {
  const tokens = args.trim().split(/\s+/).filter(Boolean).map((token) => token.toLowerCase());
  const kind = tokens.find((token) => /^(user|admin|group)$/.test(token)) as
    | 'user'
    | 'admin'
    | 'group'
    | undefined;
  if (!kind) {
    await reply(
      ctx,
      '用法：\n' +
        '• `/remove user @某人` — 移出用户白名单\n' +
        '• `/remove admin @某人` — 移出管理员\n' +
        '• `/remove group` — 把当前群移出响应群名单',
    );
    return;
  }

  if (kind === 'group') {
    if (ctx.chatMode === 'p2p') {
      await reply(ctx, '`/remove group` 请在要移除的群里发，私聊里没有可移除的群。');
      return;
    }
    const chatId = ctx.msg.chatId;
    let missing = false;
    await saveAccessConfig(ctx, (current) => {
      const list = new Set(current.allowedChats);
      missing = !list.has(chatId);
      list.delete(chatId);
      return {
        ...current,
        allowedChats: [...list],
      };
    });
    if (missing) {
      await reply(ctx, '✅ 当前群本来就不在响应名单里，无需移除。');
      return;
    }
    await reply(ctx, '✅ 已把当前群移出响应群名单。');
    return;
  }

  const targets = mentionTargets(ctx);
  if (targets.length === 0) {
    await reply(ctx, `请 @ 上要移除的人，例如：\`/remove ${kind} @某人\`。`);
    return;
  }

  const listKey = kind === 'user' ? 'allowedUsers' : 'admins';
  const removed: string[] = [];
  const notThere: string[] = [];
  await saveAccessConfig(ctx, (current) => {
    const list = new Set(current[listKey]);
    removed.length = 0;
    notThere.length = 0;
    for (const target of targets) {
      if (list.has(target.openId)) {
        list.delete(target.openId);
        removed.push(target.name ?? target.openId);
      } else {
        notThere.push(target.name ?? target.openId);
      }
    }
    return {
      ...current,
      [listKey]: [...list],
    };
  });
  const label = kind === 'user' ? '用户白名单' : '管理员';
  const parts: string[] = [];
  if (removed.length > 0) parts.push(`✅ 已把 ${removed.join('、')} 移出${label}。`);
  if (notThere.length > 0) parts.push(`${notThere.join('、')} 本来就不在${label}里，无需移除。`);
  await reply(ctx, parts.join('\n'));
}

function mentionTargets(ctx: CommandContext): Array<{ openId: string; name?: string }> {
  return (ctx.msg.mentions ?? [])
    .filter((mention) => !mention.isBot && typeof mention.openId === 'string' && mention.openId)
    .map((mention) => ({
      openId: mention.openId as string,
      ...(mention.name ? { name: mention.name } : {}),
    }));
}

async function saveAccessConfig(
  ctx: CommandContext,
  mutate: (access: ProfileAccess) => ProfileAccess,
): Promise<ProfileAccess> {
  return configOps.saveAccessConfig(ctx.controls, mutate);
}

// ────────────── /config — preferences form ──────────────

async function handleConfig(args: string, ctx: CommandContext): Promise<void> {
  const sub = args.trim().split(/\s+/)[0] ?? '';
  switch (sub) {
    case '':
      return showConfigForm(ctx);
    case 'submit':
      return submitConfig(ctx);
    case 'cancel':
      return cancelConfig(ctx);
    default:
      await reply(ctx, '用法:`/config`');
  }
}

async function showConfigForm(ctx: CommandContext): Promise<void> {
  await Promise.all([
    ctx.controls.refreshOwner(ctx.channel).catch(() => {}),
    fetchKnownChats(ctx.channel)
      .then((chats) => {
        if (chats.length > 0) ctx.controls.knownChats = chats;
      })
      .catch(() => {}),
  ]);

  const ms = getRunIdleTimeoutMs(ctx.controls.cfg);
  const access = ctx.controls.profileConfig.access;
  // Surface the local web console URL when the supervisor (`--web-ui`) is
  // running — read from the host sidecar and confirm the owning process is
  // alive so we don't advertise a stale address.
  const sidecar = await readUiSidecar(commandProfilePaths(ctx).hostUiFile).catch(() => undefined);
  const consoleUrl = sidecar && isAlive(sidecar.pid) ? sidecar.url : undefined;
  const card = configFormCard({
    agentKind: ctx.controls.profileConfig.agentKind,
    mode: ctx.controls.profileConfig.mode,
    model: normalizeModelSelection(
      ctx.controls.profileConfig.agentKind,
      ctx.controls.cfg.preferences?.model,
    ),
    messageReply: getMessageReplyMode(ctx.controls.cfg),
    showToolCalls: getShowToolCalls(ctx.controls.cfg),
    cotMessages: getCotMessages(ctx.controls.cfg),
    maxConcurrentRuns: getMaxConcurrentRuns(ctx.controls.cfg),
    maxPendingMessages: getMaxPendingMessages(ctx.controls.cfg),
    maxMessageChars: getMaxMessageChars(ctx.controls.cfg),
    maxPromptChars: getMaxPromptChars(ctx.controls.cfg),
    maxOutputChars: getMaxOutputChars(ctx.controls.cfg),
    outputThrottleMs: getOutputThrottleMs(ctx.controls.cfg),
    runIdleTimeoutMinutes: ms ? Math.round(ms / 60_000) : 0,
    requireMentionInGroup: getRequireMentionInGroup(ctx.controls.cfg),
    larkCliIdentity: ctx.controls.profileConfig.larkCli.identityPreset,
    allowedUsers: access.allowedUsers,
    allowedChats: access.allowedChats,
    admins: access.admins,
    knownChats: ctx.controls.knownChats ?? [],
    ...(consoleUrl ? { consoleUrl } : {}),
  });
  if (ctx.fromCardAction) await recallMessage(ctx, ctx.msg.messageId);
  await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx));
}

async function showResultCardInPlace(
  ctx: CommandContext,
  formMsgId: string,
  card: object,
): Promise<void> {
  try {
    await updateManagedCard(ctx.channel, formMsgId, card);
  } catch (err) {
    log.warn('command', 'config-card-update-fallback', { err: String(err) });
    await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx)).catch((fallbackErr) =>
      log.warn('command', 'config-card-fallback-send-failed', {
        err: String(fallbackErr),
      }),
    );
  }
  forgetManagedCard(formMsgId);
}

async function cancelConfig(ctx: CommandContext): Promise<void> {
  if (ctx.fromCardAction) {
    const formMsgId = ctx.msg.messageId;
    void (async () => {
      await new Promise((r) => setTimeout(r, FORM_SETTLE_MS));
      await showResultCardInPlace(ctx, formMsgId, configCancelledCard());
    })();
  }
}

async function submitConfig(ctx: CommandContext): Promise<void> {
  const fv = ctx.formValue ?? {};
  const rawReply = String(fv.message_reply ?? '').trim();
  const messageReply: MessageReplyMode =
    rawReply === 'markdown' || rawReply === 'text' || rawReply === 'card'
      ? (rawReply as MessageReplyMode)
      : getMessageReplyMode(ctx.controls.cfg);
  const rawTools = String(fv.show_tool_calls ?? '').trim();
  const showToolCalls = rawTools !== 'hide';
  // Parse the model picker. Unexpected / empty values keep the current
  // selection. Store `undefined` for the "default" sentinel to keep config
  // tidy (resolveModelArg treats both the same way).
  const agentKind = ctx.controls.profileConfig.agentKind;
  const rawModel = String(fv.model ?? '').trim();
  const previousModelSelection = normalizeModelSelection(
    agentKind,
    ctx.controls.cfg.preferences?.model,
  );
  const modelValid = rawModel !== '' && supportedModels(agentKind).some((m) => m.value === rawModel);
  const modelSelection = modelValid
    ? rawModel
    : previousModelSelection;
  const model = modelSelection === DEFAULT_MODEL ? undefined : modelSelection;
  const rawCotMessages = String(fv.cot_messages ?? '').trim();
  const cotMessages =
    rawCotMessages === 'brief'
      ? 'brief'
      : rawCotMessages === 'detailed' || rawCotMessages === 'on'
        ? 'detailed'
        : rawCotMessages === 'off'
          ? 'off'
          : getCotMessages(ctx.controls.cfg);
  // Parse max_concurrent_runs; invalid input falls back to current value.
  const rawMaxCC = String(fv.max_concurrent_runs ?? '').trim();
  const parsedMaxCC = Number(rawMaxCC);
  const maxConcurrentRuns =
    Number.isFinite(parsedMaxCC) && parsedMaxCC >= 1
      ? Math.min(50, Math.floor(parsedMaxCC))
      : getMaxConcurrentRuns(ctx.controls.cfg);
  const maxPendingMessages = parseBoundedIntegerPreference(
    fv.max_pending_messages,
    getMaxPendingMessages(ctx.controls.cfg),
    1,
    500,
  );
  const maxMessageChars = parseBoundedIntegerPreference(
    fv.max_message_chars,
    getMaxMessageChars(ctx.controls.cfg),
    256,
    200_000,
  );
  const maxPromptChars = parseBoundedIntegerPreference(
    fv.max_prompt_chars,
    getMaxPromptChars(ctx.controls.cfg),
    1_024,
    1_000_000,
  );
  const maxOutputChars = parseBoundedIntegerPreference(
    fv.max_output_chars,
    getMaxOutputChars(ctx.controls.cfg),
    1_024,
    2_000_000,
  );
  const outputThrottleMs = parseBoundedIntegerPreference(
    fv.output_throttle_ms,
    getOutputThrottleMs(ctx.controls.cfg),
    50,
    5_000,
  );
  // Parse run_idle_timeout_minutes. 0 disables; otherwise clamp 1-120.
  // Empty string keeps current value.
  const rawIdle = String(fv.run_idle_timeout_minutes ?? '').trim();
  const currentIdleMs = getRunIdleTimeoutMs(ctx.controls.cfg);
  const currentIdleMinutes = currentIdleMs ? Math.round(currentIdleMs / 60_000) : 0;
  let runIdleTimeoutMinutes: number;
  if (rawIdle === '') {
    runIdleTimeoutMinutes = currentIdleMinutes;
  } else {
    const parsedIdle = Number(rawIdle);
    if (!Number.isFinite(parsedIdle) || parsedIdle < 0) {
      runIdleTimeoutMinutes = currentIdleMinutes;
    } else if (parsedIdle === 0) {
      runIdleTimeoutMinutes = 0;
    } else {
      runIdleTimeoutMinutes = Math.min(120, Math.max(1, Math.floor(parsedIdle)));
    }
  }
  // Parse require_mention_in_group. Empty / unexpected keeps current.
  const rawRequireMention = String(fv.require_mention_in_group ?? '').trim();
  let requireMentionInGroup: boolean;
  if (rawRequireMention === 'yes') requireMentionInGroup = true;
  else if (rawRequireMention === 'no') requireMentionInGroup = false;
  else requireMentionInGroup = getRequireMentionInGroup(ctx.controls.cfg);
  // Parse deployment mode. Empty / unexpected keeps current.
  const rawMode = String(fv.deploy_mode ?? '').trim();
  const mode: ProfileMode =
    rawMode === 'team' || rawMode === 'personal'
      ? rawMode
      : ctx.controls.profileConfig.mode;
  const rawLarkCliIdentity = String(fv.lark_cli_identity ?? '').trim();
  const larkCliIdentity =
    rawLarkCliIdentity === 'user-default' || rawLarkCliIdentity === 'bot-only'
      ? rawLarkCliIdentity
      : ctx.controls.profileConfig.larkCli.identityPreset;
  // Effective preset = what actually gets applied to lark-cli. Team mode forces
  // bot-only regardless of the stored identity select; the select value is still
  // saved verbatim so it comes back when switching to personal mode. Re-apply
  // the lark-cli policy whenever the *effective* preset changes (covers both a
  // direct identity-select change and a personal↔team flip).
  const nextEffectiveIdentity: LarkCliIdentityPreset =
    mode === 'team' ? 'bot-only' : larkCliIdentity;
  const previousEffectiveIdentity = effectiveLarkCliIdentity(ctx.controls.profileConfig);
  const larkCliIdentityChanged = nextEffectiveIdentity !== previousEffectiveIdentity;

  const formMsgId = ctx.msg.messageId;
  const access = ctx.controls.profileConfig.access;

  // Detach: same reason as account submit — Lark's client locks the form
  // while the cardAction handler is running. Wait out FORM_SETTLE_MS *after*
  // returning so the in-place card update sticks.
  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) {
        await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
      }
    };

    const nextPreferences: AppPreferences = {
      ...(ctx.controls.cfg.preferences ?? {}),
      model,
      messageReply,
      // Mark the messageReply value as living in the new (post-0.1.27)
      // semantic — `text` now means real plain text, not the lightweight
      // markdown card. Set unconditionally on every submit so a user who
      // explicitly picks any option gets out of the legacy-coerce path.
      messageReplyMigrated: true,
      showToolCalls,
      cotMessages,
      maxConcurrentRuns,
      maxPendingMessages,
      maxMessageChars,
      maxPromptChars,
      maxOutputChars,
      outputThrottleMs,
      runIdleTimeoutMinutes,
      requireMentionInGroup,
    };

    let failureStep = 'config.save';
    let larkCliPolicyApplied = false;
    try {
      if (larkCliIdentityChanged) {
        failureStep = 'config.lark-cli-policy';
        const applied = await applyConfigLarkCliIdentityPolicy(ctx, nextEffectiveIdentity);
        if (!applied) {
          throw new Error('lark-cli identity policy apply failed');
        }
        larkCliPolicyApplied = true;
        failureStep = 'config.save';
      }
      await savePreferencesConfig(ctx, nextPreferences, requireMentionInGroup, larkCliIdentity, mode);
    } catch (err) {
      let rollbackFailed = false;
      if (larkCliIdentityChanged) {
        const rolledBack = await applyConfigLarkCliIdentityPolicy(ctx, previousEffectiveIdentity);
        if (!rolledBack) {
          rollbackFailed = true;
          log.warn('command', 'lark-cli-identity-policy-rollback-failed', {
            profile: ctx.controls.profile,
            identity: previousEffectiveIdentity,
          });
        }
      }
      log.fail('command', err, { step: failureStep });
      reportMetric('command_fail', 1, { step: failureStep });
      await waitForSettle();
      await showResultCardInPlace(
        ctx,
        formMsgId,
        configFailedCard(configFailureMessage(failureStep, rollbackFailed, larkCliPolicyApplied)),
      );
      return;
    }

    log.info('command', 'config-saved', {
      mode,
      messageReply,
      showToolCalls,
      cotMessages,
      maxConcurrentRuns,
      maxPendingMessages,
      maxMessageChars,
      maxPromptChars,
      maxOutputChars,
      outputThrottleMs,
      runIdleTimeoutMinutes,
      requireMentionInGroup,
      larkCliIdentity,
      allowedUsersCount: access.allowedUsers.length,
      allowedChatsCount: access.allowedChats.length,
      adminsCount: access.admins.length,
    });
    // /config 的模型选择和 /model 共用同一份“上次选择”，避免之后新建
    // 会话时被更早的 /model 记忆覆盖。
    if (agentKind === 'codex' && modelSelection !== previousModelSelection) {
      ctx.sessionCatalog?.setLastModelSelection({
        model: modelSelection === DEFAULT_MODEL ? null : modelSelection,
        reasoningEffort: null,
      });
    }
    await waitForSettle();
    await showResultCardInPlace(
      ctx,
      formMsgId,
      configSavedCard({
        agentKind,
        mode,
        model: modelSelection,
        messageReply,
         showToolCalls,
         cotMessages,
         maxConcurrentRuns,
         maxPendingMessages,
         maxMessageChars,
         maxPromptChars,
         maxOutputChars,
         outputThrottleMs,
         runIdleTimeoutMinutes,
        requireMentionInGroup,
        larkCliIdentity,
        allowedUsers: access.allowedUsers,
        allowedChats: access.allowedChats,
        admins: access.admins,
        knownChats: ctx.controls.knownChats ?? [],
      }),
    );

    // "群里不需要 @ bot" only works if the app can actually receive non-@
    // group messages (`im:message.group_msg`). When the user opts in, verify
    // the scope and, if missing, push a one-click re-authorization link.
    if (!requireMentionInGroup) {
      await promptGroupMsgScopeIfMissing(ctx);
    }
  })();
}

/** 解析配置表单中的整数并限制到安全范围；空值或非法值保留当前值。 */
function parseBoundedIntegerPreference(
  value: unknown,
  current: number,
  minimum: number,
  maximum: number,
): number {
  const raw = String(value ?? '').trim();
  if (!raw) return current;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return current;
  return Math.min(maximum, Math.max(minimum, Math.floor(parsed)));
}

/**
 * When the user enables "群里不需要 @ bot", confirm the app holds the
 * `im:message.group_msg` scope. If it's missing, generate an incremental
 * authorization link and push a guidance card; once the user finishes
 * authorizing, swap the card to a success state in place. Best-effort — any
 * failure here is logged and swallowed (the saved-config card already showed).
 */
async function promptGroupMsgScopeIfMissing(ctx: CommandContext): Promise<void> {
  const appId = ctx.controls.cfg.accounts.app.id;
  // `false` = confirmed missing; `null` = lookup failed → don't nag.
  const has = await hasGroupMsgScope(ctx.channel, appId);
  if (has !== false) return;
  log.info('command', 'group-msg-scope-missing', { appId });

  let link;
  try {
    link = await requestScopeGrantLink({ appId, tenantScopes: [GROUP_MSG_SCOPE] });
  } catch (err) {
    log.warn('command', 'scope-grant-link-failed', { err: String(err) });
    return;
  }

  const expireMins = Math.max(1, Math.round(link.expireIn / 60));
  let sent;
  try {
    sent = await sendManagedCard(
      ctx.channel,
      ctx.msg.chatId,
      groupMsgScopeGrantCard(link.url, expireMins),
    );
  } catch (err) {
    log.warn('command', 'scope-grant-card-send-failed', { err: String(err) });
    return;
  }

  // Detached: flip the card to "授权成功" once the user authorizes (or just
  // clean up the managed-card mapping if the link expires / is aborted).
  void link.completion.then(
    async () => {
      log.info('command', 'group-msg-scope-granted', { appId });
      await updateManagedCard(ctx.channel, sent.messageId, groupMsgScopeGrantedCard()).catch(
        () => {},
      );
      forgetManagedCard(sent.messageId);
    },
    (err) => {
      log.info('command', 'scope-grant-not-completed', { err: String(err) });
      forgetManagedCard(sent.messageId);
    },
  );
}

function configFailureMessage(step: string, rollbackFailed: boolean, larkCliPolicyApplied: boolean): string {
  if (rollbackFailed) {
    return '保存失败，且 lark-cli 身份策略回滚失败。请执行 /status 检查当前状态。';
  }
  if (larkCliPolicyApplied && step === 'config.save') {
    return '保存失败，lark-cli 身份策略已回滚。请重新打开 /config 确认当前状态。';
  }
  if (step === 'config.lark-cli-policy') {
    return 'lark-cli 身份策略未生效，未做任何修改。';
  }
  return '配置未写入，未做任何修改。';
}

function commandProfilePaths(ctx: CommandContext) {
  return resolveAppPaths({
    rootDir: dirname(ctx.controls.configPath),
    profile: ctx.controls.profile,
  });
}

async function applyConfigLarkCliIdentityPolicy(
  ctx: CommandContext,
  larkCliIdentity: ProfileConfig['larkCli']['identityPreset'],
): Promise<boolean> {
  return configOps.applyProfileLarkCliIdentity(ctx.controls, larkCliIdentity);
}

async function saveAccountConfig(
  ctx: CommandContext,
  newCfg: AppConfig,
  plaintextSecret: string,
): Promise<void> {
  return configOps.saveAccountConfig(ctx.controls, newCfg, plaintextSecret);
}

async function savePreferencesConfig(
  ctx: CommandContext,
  preferences: AppPreferences,
  requireMentionInGroup: boolean,
  larkCliIdentity: ProfileConfig['larkCli']['identityPreset'],
  mode: ProfileMode,
): Promise<void> {
  return configOps.savePreferencesConfig(
    ctx.controls,
    preferences,
    requireMentionInGroup,
    larkCliIdentity,
    mode,
  );
}

// ────────────── /meeting — in-meeting agent (智能体入会) ──────────────

/**
 * `/meeting` drives the bot's presence in a Feishu video meeting: join by
 * 9-digit number, leave, inspect what the session has captured, and ask the
 * agent a question with the meeting transcript as context.
 */
async function handleMeeting(args: string, ctx: CommandContext): Promise<void> {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const sub = parts[0] ?? '';
  const rest = parts.slice(1).join(' ');
  const manager = ctx.controls.meeting;

  if (!ctx.controls.profileConfig.meeting.enabled) {
    await reply(
      ctx,
      '会议智能体未启用。在 `/config` 或 Web 控制台里开启「会议智能体」后重启 bot 即可。',
    );
    return;
  }
  if (!manager) {
    await reply(ctx, '会议能力未就绪（channel 未连接或启用后尚未重启）。');
    return;
  }

  switch (sub) {
    case '':
    case 'status':
      await replyMeetingStatus(ctx, manager);
      return;
    case 'join': {
      const meetingNo = rest.replace(/\s/g, '');
      if (!isMeetingNo(meetingNo)) {
        await reply(ctx, '用法：`/meeting join <9位会议号>`（只接受 9 位纯数字，不是会议链接）');
        return;
      }
      try {
        const session = await manager.join(meetingNo, { originChatId: ctx.msg.chatId });
        await reply(
          ctx,
          `✅ 已入会 **${session.topic ?? meetingNo}**\n` +
            `会议号 ${session.meetingNo} · 会中发 \`${ctx.controls.profileConfig.meeting.trigger} 你的问题\` 可以问我\n` +
            '`/meeting notes` 总结 · `/meeting leave` 离会',
        );
      } catch (err) {
        await reply(ctx, `入会失败：${describeMeetingError(err)}`);
      }
      return;
    }
    case 'leave': {
      const picked = pickMeetingSession(manager, ctx, rest);
      if (!picked.ok) {
        await reply(ctx, picked.message);
        return;
      }
      await manager.leave(picked.session.meetingId);
      await reply(ctx, `✅ 已离会（会议号 ${picked.session.meetingNo}）`);
      return;
    }
    case 'transcript': {
      // Shows exactly what the agent is given as context. Without this, "why
      // did it mention X?" is unanswerable — the buffer is invisible.
      const picked = pickMeetingSession(manager, ctx, rest);
      if (!picked.ok) {
        await reply(ctx, picked.message);
        return;
      }
      const lines = picked.session.recentTranscript();
      if (lines.length === 0) {
        await reply(
          ctx,
          '字幕缓冲为空 —— agent 这次拿到的会议上下文是「（暂无字幕）」。\n' +
            '注意：同一场会里 agent 复用一个会话，**早先轮次**的字幕仍留在它自己的对话历史里，' +
            '所以它可能引用缓冲里已经没有的内容。`/new` 可以清掉该会话记忆。',
        );
        return;
      }
      const tail = lines.slice(-30);
      await reply(
        ctx,
        [
          `字幕缓冲共 ${lines.length} 条${tail.length < lines.length ? `，以下是最近 ${tail.length} 条` : ''}：`,
          '```',
          ...tail,
          '```',
        ].join('\n'),
      );
      return;
    }
    case 'stop': {
      const picked = pickMeetingSession(manager, ctx, rest);
      if (!picked.ok) {
        await reply(ctx, picked.message);
        return;
      }
      const stopped = ctx.activeRuns.interrupt(meetingScopeId(picked.session.meetingId));
      await reply(ctx, stopped ? '✅ 已中断该会议的当前任务。' : '该会议当前没有正在执行的任务。');
      return;
    }
    case 'notes':
    case 'ask': {
      // `notes` takes an optional meeting number; `ask` takes the question, so
      // only `notes` can disambiguate positionally.
      const picked = pickMeetingSession(manager, ctx, sub === 'notes' ? rest : '');
      if (!picked.ok) {
        await reply(ctx, picked.message);
        return;
      }
      const session = picked.session;
      const question =
        sub === 'notes'
          ? '请基于以上会议字幕做一份简洁纪要：讨论了什么、结论、待办（如有）。'
          : rest;
      if (!question) {
        await reply(ctx, '用法：`/meeting ask <问题>`');
        return;
      }
      if (!ctx.runExecutor) {
        await reply(ctx, '当前上下文无法执行 agent（缺少 run executor）。');
        return;
      }
      await reply(ctx, sub === 'notes' ? '正在总结会议…' : '正在思考…');
      try {
        const answer = await answerInMeeting(
          {
            session,
            channel: ctx.channel,
            controls: ctx.controls,
            executor: ctx.runExecutor,
            activeRuns: ctx.activeRuns,
            sessions: ctx.sessions,
            ...(ctx.sessionCatalog ? { sessionCatalog: ctx.sessionCatalog } : {}),
            workspaces: ctx.workspaces,
          },
          question,
          // Typed privately -> answer only to the caller. Broadcasting a
          // summary somebody asked for in a DM would surprise the meeting.
          { deliver: 'caller' },
        );
        await reply(ctx, answer || '（没有产生回答）');
      } catch (err) {
        await reply(ctx, `执行失败：${describeMeetingError(err)}`);
      }
      return;
    }
    default:
      await reply(
        ctx,
        [
          '用法：',
          '`/meeting` — 状态',
          '`/meeting join <9位会议号>` — 让 bot 入会',
          '`/meeting leave [会议号]` — 离会',
          '`/meeting notes [会议号]` — 基于字幕做纪要（只发给你）',
          '`/meeting stop [会议号]` — 中断该会议卡住的任务',
          '`/meeting transcript [会议号]` — 看 agent 实际拿到的字幕上下文',
          '`/meeting ask <问题>` — 带会议上下文提问',
        ].join('\n'),
      );
  }
}

type PickedSession =
  | { ok: true; session: MeetingSession }
  | { ok: false; message: string };

/**
 * Resolve which meeting a command targets when the bot may be in several.
 *
 * Order: explicit 9-digit number → the only meeting → the only meeting joined
 * from *this* chat → otherwise ask, listing the candidates. Silently defaulting
 * to "the first one" would act on the wrong meeting.
 */
function pickMeetingSession(
  manager: MeetingManager,
  ctx: CommandContext,
  explicit: string,
): PickedSession {
  const wanted = explicit.replace(/\s/g, '');
  if (wanted) {
    const found = manager.byMeetingNo(wanted);
    return found
      ? { ok: true, session: found }
      : { ok: false, message: `没找到会议号 ${wanted} 对应的会议。用 \`/meeting\` 看当前在跟哪几场。` };
  }

  const all = manager.all();
  if (all.length === 0) {
    return { ok: false, message: '当前没有在跟的会议。先 `/meeting join <9位会议号>`。' };
  }
  if (all.length === 1) return { ok: true, session: all[0]! };

  // Multiple meetings: prefer the one started from this chat.
  const fromHere = all.filter((s) => s.originChatId === ctx.msg.chatId);
  if (fromHere.length === 1) return { ok: true, session: fromHere[0]! };

  const list = all.map((s) => `- ${s.meetingNo}${s.topic ? `（${s.topic}）` : ''}`).join('\n');
  return {
    ok: false,
    message: `当前在跟 ${all.length} 场会议，请指定会议号：\n${list}\n\n例如 \`/meeting notes ${all[0]!.meetingNo}\``,
  };
}

async function replyMeetingStatus(ctx: CommandContext, manager: MeetingManager): Promise<void> {
  const sessions = manager.list();
  const push = manager.pushHealth();
  const pushLine = push.hooked
    ? `推送：已挂载，累计收到 ${push.received} 条${push.received === 0 ? '（尚未收到，可能还没在后台订阅 vc.bot.* 事件）' : ''}`
    : `推送：未挂载（${push.reason ?? '未知原因'}），仅靠轮询`;

  if (sessions.length === 0) {
    await reply(ctx, [`当前没有在跟的会议。`, pushLine, '', '`/meeting join <9位会议号>` 开始。'].join('\n'));
    return;
  }
  const lines = sessions.map(
    (s) =>
      `- **${s.topic ?? s.meetingNo}**（${s.meetingNo}）· 来源 ${s.source === 'push' ? '推送' : '轮询'}` +
      ` · 字幕 ${s.transcriptLines} 条 · 参会 ${s.participants} 人`,
  );
  await reply(ctx, [`正在跟 ${sessions.length} 场会议：`, ...lines, '', pushLine].join('\n'));
}
