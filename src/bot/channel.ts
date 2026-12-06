import type {
  LarkChannel,
  LarkChannelOptions,
  NormalizedMessage,
} from '@larksuite/channel';
import { createLarkChannel } from '@larksuite/channel';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { claudeCapability, codexCapability } from '../agent/capability';
import { modelLabel, normalizeModelSelection, resolveModelArg } from '../agent/models';
import {
  buildAgentPrompt,
  type BridgePromptInteractiveCard,
  type BridgePromptQuotedMessage,
  type BridgePromptTopicMessage,
} from '../agent/prompt';
import type { AgentAdapter, AgentEvent } from '../agent/types';
import { handleCardAction } from '../card/dispatcher';
import { CallbackAuth } from '../card/callback-auth';
import { CallbackNonceStore } from '../card/callback-store';
import { renderCard } from '../card/run-renderer';
import {
  finalizeIfRunning,
  initialState,
  markIdleTimeout,
  markInterrupted,
  reduce,
  type RunState,
} from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { tryHandleCommand, type Controls } from '../commands';
import type { AppConfig } from '../config/schema';
import {
  getAgentStopGraceMs,
  getCotMessages,
  getMaxConcurrentRuns,
  getMaxMessageChars,
  getMaxPendingMessages,
  getMaxPromptChars,
  getMaxOutputChars,
  getOutputThrottleMs,
  getMessageReplyMode,
  getRunIdleTimeoutMs,
  getShowToolCalls,
} from '../config/schema';
import { resolveAppSecret } from '../config/secret-resolver';
import { log, reportMetric, withTrace } from '../core/logger';
import { MediaCache, type LocalAttachment } from '../media/cache';
import {
  toPolicyAttachment,
  toPromptAttachment,
} from '../media/attachment';
import { canUseDm, canUseGroup, requireMentionForChat } from '../policy/access';
import { MeetingManager } from '../meeting/manager';
import type { VcRequestClient } from '../meeting/api';
import { attachMeetingAgent, summarizeEndedMeeting } from '../meeting/orchestrator';
import type { ScopeContext } from '../policy/run-policy';
import { createOwnerRefreshController } from '../policy/owner';
import { RunExecutor } from '../runtime/run-executor';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import type { ProjectStore } from '../project/store';
import type { ProjectRoute } from '../project/types';
import { ActiveRuns, type RunHandle } from './active-runs';
import { ChatModeCache, type ChatMode } from './chat-mode-cache';
import { handleCommentMention } from './comments';
import { recordRunSessionEvent, recordRunSummary, startRunFlow } from './run-flow';
import { commandSessionCatalogIdentity } from './session-catalog-identity';
import { startKeepalive } from './keepalive';
import { PendingQueue } from './pending-queue';
import { MessageIdDeduper } from './message-id-deduper';
import { ProcessPool } from './process-pool';
import { fetchQuotedContext, fetchTopicContext, type QuotedContext } from './quote';
import { lookupMessageThreadId } from './thread-id';
import { fetchKnownChats } from './lark-info';
import type { AppPaths } from '../config/app-paths';
import { resolveAppPaths } from '../config/app-paths';
import { readRecentCodexThreadMessages } from '../session/codex-history';
import {
  consumeCotEvents,
  CotClient,
  CotPublisher,
  finalAnswerOnlyState,
} from './cot';

const DEBOUNCE_MS = 600;
const STREAM_TERMINAL_GRACE_MS = 3000;

// Lark SDK logs API errors at error level even when the caller catches them.
// These specific codes are EXPECTED in our flow (wiki-node lookup that
// usually misses, fileComment.get that we deliberately let fall back to
// .list) and the surrounding noise is already covered by our own logs.
const SUPPRESSED_API_ERROR_CODES = new Set([
  131005, // wiki.space.getNode "not found" — the doc isn't a wiki node
  1069307, // drive.fileComment.get "not exist" — fall back to .list
  1069302, // drive.fileCommentReply.create — whole-doc comments don't accept replies; fall back to fileComment.create
]);

/**
 * 把 SDK 泛化连接错误里的 cause 展开到 message。
 *
 * 例如 bot identity 失败的真实原因是
 * `failed to get tenant_access_token, code: 21001, msg: ...`，
 * 不展开时界面只能看到 "could not resolve bot identity"。
 */
function enrichConnectError(err: unknown, cfg: AppConfig): Error {
  if (!(err instanceof Error)) return new Error(String(err));
  const cause = (err as { cause?: unknown }).cause;
  const detail =
    cause instanceof Error
      ? cause.message
      : typeof cause === 'string'
        ? cause
        : '';
  if (!detail || err.message.includes(detail)) return err;
  let hint = '';
  if (detail.includes('21001')) {
    const base =
      cfg.accounts.app.tenant === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
    hint =
      `请打开 ${base}/app/${cfg.accounts.app.id}/baseinfo 检查：` +
      '应用需为企业自建应用（个人版/豆包账号可能不支持）、已启用并发布，IP 白名单需放行或关闭';
  } else if (detail.includes('10014')) {
    hint = 'App Secret 不正确，请在飞书开放平台重新复制最新 Secret';
  }
  const separator = hint ? (/[。.!?]$/.test(detail) ? '' : '。') : '';
  return new Error(`${err.message}：${detail}${separator}${hint}`, { cause: err });
}

const SUPPRESSED_ENDPOINT_API_ERRORS = [
  {
    code: 99991672,
    urlPart: '/open-apis/wiki/v2/spaces/get_node',
  },
];

function codeFromObj(m: unknown): number | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const top = (m as { code?: unknown }).code;
  if (typeof top === 'number') return top;
  const nested = (m as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
  return typeof nested === 'number' ? nested : undefined;
}

function urlFromObj(m: unknown): string | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const configUrl = (m as { config?: { url?: unknown } })?.config?.url;
  if (typeof configUrl === 'string') return configUrl;
  const requestPath = (m as { request?: { path?: unknown } })?.request?.path;
  return typeof requestPath === 'string' ? requestPath : undefined;
}

function isSuppressedSdkMessage(msg: unknown): boolean {
  if (Array.isArray(msg)) return msg.some(isSuppressedSdkMessage);
  const code = codeFromObj(msg);
  if (code === undefined) return false;
  if (SUPPRESSED_API_ERROR_CODES.has(code)) return true;
  const url = urlFromObj(msg);
  return SUPPRESSED_ENDPOINT_API_ERRORS.some(
    (rule) => code === rule.code && url?.includes(rule.urlPart),
  );
}

export function shouldSuppressSdkErrorLog(args: unknown[]): boolean {
  return args.some(isSuppressedSdkMessage);
}

function buildQuietLogger(): {
  error: (...m: unknown[]) => void;
  warn: (...m: unknown[]) => void;
  info: (...m: unknown[]) => void;
  debug: (...m: unknown[]) => void;
  trace: (...m: unknown[]) => void;
} {
  return {
    error: (...args: unknown[]) => {
      if (shouldSuppressSdkErrorLog(args)) return;
      log.warn('sdk', 'error', { args: stringifyArgs(args) });
    },
    warn: (...args: unknown[]) => log.warn('sdk', 'warn', { args: stringifyArgs(args) }),
    info: (...args: unknown[]) => log.info('sdk', 'info', { args: stringifyArgs(args) }),
    debug: () => {},
    trace: () => {},
  };
}

function stringifyArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
}

export interface BridgeChannel {
  channel: LarkChannel;
  disconnect(): Promise<void>;
}

export interface StartChannelDeps {
  cfg: AppConfig;
  agent: AgentAdapter;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  /** 可选项目注册表；启用后群聊普通消息必须绑定项目。 */
  projectStore?: ProjectStore;
  controls: Controls;
  appPaths?: Pick<AppPaths, 'secretsFile' | 'keystoreSaltFile' | 'mediaDir'> &
    Partial<Pick<AppPaths, 'messageIdsFile'>>;
}

export async function startChannel(deps: StartChannelDeps): Promise<BridgeChannel> {
  const { cfg, agent, sessions, sessionCatalog, workspaces, controls } = deps;
  const activeRuns = new ActiveRuns();
  // ChatModeCache stays per-bridge-instance — invalidated on restart along
  // with everything else. Topic-mode chats only need one chat.get() call ever.
  const chatModeCache = new ChatModeCache();
  // Concurrency cap — reads `preferences.maxConcurrentRuns` on each acquire,
  // so /config bumps take effect for the next run.
  const pool = new ProcessPool(() => getMaxConcurrentRuns(controls.cfg));
  const executor = new RunExecutor({ agent, pool, activeRuns });

  // Resolve the App Secret to plaintext. The config field can be a literal
  // string, a "${VAR}" template, or a {source, id} SecretRef referencing
  // the encrypted keystore / env / file / exec provider. Re-resolved on
  // every startChannel so /account change picks up new secrets.
  const appSecret = await resolveAppSecret(cfg, deps.appPaths);
  const callbackNonceStore = deps.appPaths?.mediaDir
    ? new CallbackNonceStore(join(dirname(deps.appPaths.mediaDir), 'callback-nonces.json'))
    : undefined;
  await callbackNonceStore?.load();
  const callbackAuth = callbackNonceStore
    ? new CallbackAuth({
        keys: [{ version: 1, secret: appSecret }],
        nonceStore: callbackNonceStore,
      })
    : undefined;
  const messageIdDeduper = new MessageIdDeduper(deps.appPaths?.messageIdsFile);
  await messageIdDeduper.load();
  const activePolicyFingerprints = new Map<string, string>();
  // Per-scope record of the model used on the last run, so a `/config` model
  // switch can inject a one-time "model changed" note into the next (resumed)
  // prompt. In-memory only: on restart the first run re-seeds silently.
  const lastRunModelByScope = new Map<string, string>();
  const cotClient = new CotClient({
    tenant: cfg.accounts.app.tenant,
    appId: cfg.accounts.app.id,
    appSecret,
  });
  const threadModeOverrideWarnedChats = new Set<string>();
  const logThreadModeOverride: LogThreadModeOverride = ({ chatId, resolvedMode, threadId }) => {
    const fields = { chatId, cachedMode: resolvedMode, threadId };
    if (threadModeOverrideWarnedChats.has(chatId)) {
      log.info('chat', 'mode-overridden-by-thread', fields);
      return;
    }
    threadModeOverrideWarnedChats.add(chatId);
    log.warn('chat', 'mode-overridden-by-thread', fields);
  };

  const opts: LarkChannelOptions = {
    appId: cfg.accounts.app.id,
    appSecret,
    domain:
      cfg.accounts.app.tenant === 'lark'
        ? 'https://open.larksuite.com'
        : 'https://open.feishu.cn',
    source: 'lark-channel-bridge',
    logger: buildQuietLogger(),
    policy: {
      dmMode: 'open',
      requireMention: false,
      respondToMentionAll: false,
    },
    // Disable per-chat serialization so we can implement our own
    // debounce + run-chain policy (see pending-queue + runChain below).
    safety: {
      chatQueue: { enabled: false },
    },
    // Attach raw Feishu event body to normalized events so we can read fields
    // the normalizer drops (e.g. action.form_value on CardKit 2.0 form submits).
    includeRawEvent: true,
    outbound: {
      streamThrottleMs: getOutputThrottleMs(cfg),
    },
    // SDK 1.65.0-alpha.3+ knobs.
    wsConfig: {
      // 3s liveness watchdog: if no inbound message arrives within 3s after
      // the last ping, SDK presumes connection dead and forces a reconnect.
      pingTimeout: 3,
    },
    // 8s handshake timeout (replaces hardcoded 15s). Fast-fail + fast-retry
    // beats slow-fail in unstable networks.
    handshakeTimeoutMs: 8_000,
    // Per-request REST timeout — without a cap a slow API can hang the
    // event-handling thread.
    httpTimeoutMs: 30_000,
    // 默认不继承系统代理，避免本机代理不可用时将飞书请求转发为 502。
    // 如确实需要代理，可由调用方在 SDK 层显式配置自定义 agent。
    respectProxyEnv: false,
  };

  const channel = createLarkChannel(opts);
  const media = new MediaCache(channel, deps.appPaths?.mediaDir);

  // Pending → run handoff: while a run is active on a chat, block its pending
  // queue so messages keep accumulating without flushing. When the run ends,
  // unblock arms a fresh quiet-window timer. Net effect: at most one run per
  // chat in flight, and everything sent during a run merges into the next
  // batch (only flushed once 600ms of silence has passed *after* the run).
  const overflowNotifiedScopes = new Set<string>();
  const pending = new PendingQueue(DEBOUNCE_MS, (scope, batch) => {
    overflowNotifiedScopes.delete(scope);
    const firstMsg = batch[0];
    if (!firstMsg) return;
    pending.block(scope);
    void withTrace({ chatId: firstMsg.chatId }, async () => {
      log.info('flush', 'start', {
        scope,
        batchSize: batch.length,
        chatId: firstMsg.chatId,
        threadId: firstMsg.threadId,
        msgId: firstMsg.messageId,
      });
      try {
        const resolvedMode = await chatModeCache.resolve(channel, firstMsg.chatId);
        // Feishu/Lark converted topic groups may still resolve as `group` from
        // the chat info API/cache, while message events already carry threadId.
        // Treat threadId as authoritative for IM messages so scope and replies
        // stay isolated per topic.
        const mode = firstMsg.threadId ? 'topic' : resolvedMode;
        if (firstMsg.threadId && resolvedMode !== 'topic') {
          chatModeCache.invalidate(firstMsg.chatId);
          logThreadModeOverride({
            chatId: firstMsg.chatId,
            resolvedMode,
            threadId: firstMsg.threadId,
          });
        }
        await runAgentBatch({
          channel,
          executor,
          sessions,
          sessionCatalog,
          workspaces,
          projectStore: deps.projectStore,
          media,
          batch,
          controls,
          cotClient,
          callbackAuth,
          activePolicyFingerprints,
          lastRunModelByScope,
          scope,
          mode,
          pending,
        });
      } catch (err) {
        log.fail('flush', err);
      } finally {
        pending.unblock(scope);
        log.info('flush', 'end');
      }
    });
  }, { maxMessages: () => getMaxPendingMessages(controls.cfg) });

  // Counter for stdout reconnect escalation; reset on `reconnected`.
  let consecutiveReconnects = 0;

  channel.on({
    message: async (msg) => {
      if (!messageIdDeduper.claim(msg.messageId)) {
        log.info('intake', 'duplicate-message', { msgId: msg.messageId, chatId: msg.chatId });
        return;
      }
      await withTrace({ chatId: msg.chatId, msgId: msg.messageId }, () =>
        intakeMessage({
          channel,
          agent,
          sessions,
          sessionCatalog,
          workspaces,
          projectStore: deps.projectStore,
          activeRuns,
          pending,
          media,
          msg,
          controls,
          chatModeCache,
          logThreadModeOverride,
          executor,
          pool,
          overflowNotifiedScopes,
        }),
      ).catch((err) => log.fail('intake', err));
    },
    reject: (evt) => {
      log.info('intake', 'reject', { chatId: evt.chatId, reason: evt.reason });
    },
    cardAction: async (evt) => {
      await withTrace({ chatId: evt.chatId, msgId: evt.messageId }, async () => {
        await handleCardAction({
          channel,
          evt,
          sessions,
          sessionCatalog,
          projectStore: deps.projectStore,
          workspaces,
          activeRuns,
          agent,
          processPool: pool,
          runExecutor: executor,
          controls,
          pending,
          chatModeCache,
          callbackAuth,
          callbackPolicyFingerprintForScope: (scope) => activePolicyFingerprints.get(scope),
        });
      }).catch((err) => log.fail('cardAction', err));
    },
    comment: async (evt) => {
      await withTrace({ chatId: 'comment' }, async () => {
        await handleCommentMention({
          channel,
          evt,
          agent,
          sessions,
          sessionCatalog,
          workspaces,
          activeRuns,
          executor,
          controls,
        }).catch((err) => log.fail('comment', err));
      }).catch((err) => log.fail('comment', err));
    },
    reconnecting: () => {
      consecutiveReconnects++;
      log.warn('ws', 'reconnecting', { consecutive: consecutiveReconnects });
      reportMetric('ws_reconnect', 1, { kind: 'ws' });
      // Stdout escalation — surface jitter that's hidden in the file log.
      if (consecutiveReconnects === 3) {
        console.error('⚠️ 已连续重连 3 次,网络可能不稳。');
      } else if (consecutiveReconnects === 10) {
        console.error('❌ 已连续重连 10 次,建议在飞书发 /reconnect 或重启 bot。');
      }
    },
    reconnected: () => {
      if (consecutiveReconnects > 1) {
        log.info('ws', 'recovered', { afterAttempts: consecutiveReconnects });
      } else {
        log.info('ws', 'reconnected');
      }
      consecutiveReconnects = 0;
    },
    // Classify common WS errors into the `network` phase so /doctor and grep
    // can find them without scanning generic `ws.fail` entries.
    error: (err) => {
      const msg = err?.message ?? String(err);
      if (/ENOTFOUND|getaddrinfo/.test(msg)) {
        log.fail('network', err, { kind: 'dns', code: err.code });
      } else if (/handshake|did not complete/.test(msg)) {
        log.fail('network', err, { kind: 'handshake-timeout', code: err.code });
      } else if (/timeout/i.test(msg)) {
        log.fail('network', err, { kind: 'timeout', code: err.code });
      } else {
        log.fail('ws', err, { code: err.code });
      }
    },
  });

  // In-meeting agent. Created before connect() so the `vc.bot.*` handlers are
  // installed on the event dispatcher before any push can arrive; sessions are
  // only created later (on /meeting join or an invite), so the late-bound
  // botOpenId getter is resolved by then.
  const meetingConfig = () => controls.profileConfig.meeting;
  let meetingManager: MeetingManager | undefined;
  if (meetingConfig().enabled) {
    meetingManager = new MeetingManager({
      client: channel.rawClient as unknown as VcRequestClient,
      config: meetingConfig,
      botOpenId: () => channel.botIdentity?.openId,
      channel,
      // Meeting over: optionally summarize to IM (config-gated inside).
      onEnded: (session) =>
        void summarizeEndedMeeting({
          session,
          channel,
          controls,
          executor,
          activeRuns,
          sessions,
          ...(sessionCatalog ? { sessionCatalog } : {}),
          workspaces,
        }).catch((err) => log.warn('meeting', 'summary-failed', { err: String(err) })),
      onSession: (session) =>
        attachMeetingAgent({
          session,
          channel,
          controls,
          executor,
          activeRuns,
          sessions,
          ...(sessionCatalog ? { sessionCatalog } : {}),
          workspaces,
        }),
    });
    meetingManager.attachPush();
    controls.meeting = meetingManager;
  }

  try {
    await channel.connect();
  } catch (err) {
    // SDK 只抛泛化文案（could not resolve bot identity...），真正的飞书
    // 返回码藏在 cause 里。把 cause 拼进 message，网页端/日志才能看到
    // 21001 / 10014 这类可操作的信息。
    throw enrichConnectError(err, cfg);
  }
  const ownerRefresh = createOwnerRefreshController({
    controls,
    source: channel,
    appId: cfg.accounts.app.id,
  });
  await ownerRefresh.start();
  const knownChatsRefresh = startKnownChatsRefreshTimer(channel, controls);

  const identity = channel.botIdentity;
  // Late-bind the bot's own IM identity into the agent adapter so the system
  // prompt can state "this open_id is you" with the real value. Covers both
  // initial start and credential-swap reconnects (both go through here).
  if (identity?.openId) {
    agent.setBotIdentity?.({
      openId: identity.openId,
      ...(identity.name ? { name: identity.name } : {}),
    });
  }
  log.info('ws', 'connected', {
    bot: identity?.name ?? 'unknown',
    openId: identity?.openId ?? '-',
    agent: `${agent.displayName} (${agent.id})`,
    appId: cfg.accounts.app.id,
    procId: controls.processId,
  });
  console.log('正在监听消息。按 Ctrl+C 退出。\n');

  // App-level keepalive: 15s probe + wake-up detection + HTTP reachability.
  // Defense-in-depth — the SDK's pingTimeout watchdog handles half-dead WS,
  // this catches anything that the SDK misses (silent state stuck, etc.).
  const probeDomain =
    cfg.accounts.app.tenant === 'lark'
      ? 'https://open.larksuite.com'
      : 'https://open.feishu.cn';
  const keepalive = startKeepalive({
    channel,
    domain: probeDomain,
    forceReconnect: () => controls.restart(),
  });

  return {
    channel,
    disconnect: async () => {
      activeRuns.pauseNewRuns('bridge-disconnect');
      ownerRefresh.stop();
      knownChatsRefresh.stop();
      keepalive.stop();
      // Stop meeting timers but stay in the meetings: /reconnect tears the
      // channel down and rebuilds it, and auto-leaving every meeting on a
      // reconnect would be surprising.
      meetingManager?.dispose();
      controls.meeting = undefined;
      pending.cancelAll();
      const [disconnectResult, stopAllResult, ...flushResults] = await Promise.allSettled([
        channel.disconnect(),
        activeRuns.stopAll(),
        sessions.flush(),
        sessionCatalog?.flush(),
        callbackNonceStore?.flush(),
        workspaces.flush(),
        deps.projectStore?.flush(),
        messageIdDeduper.flush(),
      ]);
      if (stopAllResult.status === 'rejected') {
        log.fail('disconnect', stopAllResult.reason, { step: 'stopAll' });
      }
      for (const [idx, result] of flushResults.entries()) {
        if (result.status === 'rejected') {
          log.fail('disconnect', result.reason, { step: `flush-${idx}` });
        }
      }
      if (disconnectResult.status === 'rejected') {
        throw disconnectResult.reason;
      }
    },
  };
}

function startKnownChatsRefreshTimer(
  channel: LarkChannel,
  controls: Controls,
): { stop(): void } {
  const intervalMs = 30 * 60 * 1000;
  const refresh = async (): Promise<void> => {
    const chats = await fetchKnownChats(channel);
    if (chats.length > 0) {
      controls.knownChats = chats;
    }
  };
  void refresh();
  const timer = setInterval(() => void refresh(), intervalMs);
  return {
    stop() {
      clearInterval(timer);
    },
  };
}

async function sendNonAllowedGroupHint(
  channel: LarkChannel,
  chatId: string,
  replyToMessageId: string,
): Promise<void> {
  const text =
    '当前群尚未加入响应列表，所以 bot 不会处理消息。\n' +
    'Bot owner/管理员可在本群发 /invite group 加入白名单。';
  try {
    await channel.send(chatId, { text }, { replyTo: replyToMessageId });
  } catch {
    await channel.send(chatId, { text });
  }
}

/**
 * The SDK (@larksuite/channel >= 0.4.1) normalizes a merge_forward whose
 * sub-messages it could not fetch — after its own retries — to this exact
 * sentinel, rather than the empty `<forwarded_messages/>` it emits for a
 * genuinely empty forward. Distinguishing the two is the whole point of that
 * fix: pre-0.4.1 a transient Feishu 5xx/timeout on `im.v1.message.get` was
 * silently indistinguishable from empty, so the agent saw an empty forward and
 * replied "转发内容是空的，请重新转发一次".
 */
const FORWARD_FETCH_FAILED_CONTENT = '<forwarded_messages status="fetch_failed"/>';

/** True when a message is a merge_forward the SDK failed to fetch (see above). */
function isForwardFetchFailed(msg: NormalizedMessage): boolean {
  return (
    msg.rawContentType === 'merge_forward' &&
    msg.content.trim() === FORWARD_FETCH_FAILED_CONTENT
  );
}

async function sendForwardFetchFailedHint(
  channel: LarkChannel,
  chatId: string,
  replyToMessageId: string,
): Promise<void> {
  const text =
    '这条合并转发的内容没能从飞书拉取到（上游超时/网络抖动，已自动重试仍失败），' +
    '所以我没收到里面的消息。麻烦稍后重新转发一次。';
  try {
    await channel.send(chatId, { text }, { replyTo: replyToMessageId });
  } catch {
    await channel.send(chatId, { text });
  }
}

interface IntakeDeps {
  channel: LarkChannel;
  agent: AgentAdapter;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  /** 项目注册表，用于构造命令上下文和限制群聊路由。 */
  projectStore?: ProjectStore;
  activeRuns: ActiveRuns;
  pending: PendingQueue;
  media: MediaCache;
  msg: NormalizedMessage;
  controls: Controls;
  chatModeCache: ChatModeCache;
  logThreadModeOverride: LogThreadModeOverride;
  executor: RunExecutor;
  pool: ProcessPool;
  /** 已提示过队列溢出的 scope，避免每条消息重复发送提示。 */
  overflowNotifiedScopes: Set<string>;
}

type LogThreadModeOverride = (input: {
  chatId: string;
  resolvedMode: ChatMode;
  threadId: string;
}) => void;

async function intakeMessage(deps: IntakeDeps): Promise<void> {
  const {
    channel,
    agent,
    sessions,
    sessionCatalog,
    workspaces,
    projectStore,
    activeRuns,
    pending,
    media,
    msg,
    controls,
    chatModeCache,
    logThreadModeOverride,
    executor,
    pool,
    overflowNotifiedScopes,
  } = deps;
  const maxMessageChars = getMaxMessageChars(controls.cfg);
  if (msg.content.length > maxMessageChars) {
    log.warn('intake', 'message-too-large', {
      chatId: msg.chatId,
      msgId: msg.messageId,
      chars: msg.content.length,
      maxMessageChars,
    });
    await channel.send(
      msg.chatId,
      { markdown: `这条消息太长（${msg.content.length} 字符），当前上限为 ${maxMessageChars}。请拆分后重试。` },
      { replyTo: msg.messageId, ...(msg.threadId ? { replyInThread: true } : {}) },
    );
    return;
  }
  const preview = msg.content.length > 80 ? `${msg.content.slice(0, 80)}…` : msg.content;
  // Resolve scope (and underlying chat mode) once at intake — every
  // downstream consumer keys off these.
  const resolvedMode = await chatModeCache.resolve(channel, msg.chatId);
  // Feishu delivers a sizable fraction of topic-group message events without a
  // `thread_id` (notably the message that opens a new topic). We route topic
  // replies (`replyInThread`) and isolate per-topic session scope off it, so a
  // missing one makes the reply escape into a brand-new topic AND collapses the
  // scope to the chat level. When getChatMode says this is a topic group but
  // the event dropped `thread_id`, backfill it from the raw message — the same
  // recovery the card-click path uses.
  let threadId = msg.threadId;
  if (!threadId && resolvedMode === 'topic') {
    threadId = await lookupMessageThreadId(channel, msg.messageId);
    if (threadId) {
      log.info('intake', 'thread-id-backfilled', {
        chatId: msg.chatId,
        msgId: msg.messageId,
        threadId,
      });
    }
  }
  // Carry the (possibly backfilled) threadId on the message so the batched
  // flush — which reads `firstMsg.threadId` for reply routing and topic scope —
  // sees it.
  const emsg: NormalizedMessage = threadId === msg.threadId ? msg : { ...msg, threadId };
  // Some groups are converted into topic groups after creation. In that state
  // getChatMode can lag behind the message event shape, so threadId is the
  // stronger signal for topic-scoped sessions and reply routing.
  const chatMode = threadId ? 'topic' : resolvedMode;
  if (threadId && resolvedMode !== 'topic') {
    chatModeCache.invalidate(msg.chatId);
    logThreadModeOverride({
      chatId: msg.chatId,
      resolvedMode,
      threadId,
    });
  }
  const scope = chatMode === 'topic' && threadId
    ? `${msg.chatId}:${threadId}`
    : msg.chatId;
  log.info('intake', 'enter', {
    scope,
    chatType: msg.chatType,
    chatMode,
    resolvedMode,
    threadId,
    msgId: msg.messageId,
    sender: msg.senderId,
    preview,
    resources: msg.resources.length,
  });

  const accessDecision =
    msg.chatType === 'p2p'
      ? canUseDm(controls.profileConfig, controls, msg.senderId)
      : canUseGroup(controls.profileConfig, controls, msg.chatId, msg.senderId);
  if (!accessDecision.ok) {
    log.info('intake', 'skip-not-allowed-user', {
      scope,
      sender: msg.senderId.slice(-6),
      reason: accessDecision.reason,
    });
    if (msg.chatType !== 'p2p' && accessDecision.reason === 'denied-chat' && msg.mentionedBot) {
      void sendNonAllowedGroupHint(channel, msg.chatId, msg.messageId).catch((err) =>
        log.warn('intake', 'non-allowed-hint-failed', { err: String(err) }),
      );
    }
    return;
  }

  // 群聊默认接收所有消息；单群 @覆盖仍可切换为仅响应 @bot。@全员由 SDK
  // (`respondToMentionAll: false`) 过滤，因此不会因为全员提醒触发运行。
  if (
    msg.chatType !== 'p2p' &&
    requireMentionForChat(controls.profileConfig, controls.cfg, msg.chatId) &&
    !msg.mentionedBot
  ) {
    log.info('intake', 'skip-no-mention', { scope, chatType: msg.chatType });
    return;
  }

  // A merge_forward whose sub-messages the SDK could not fetch (transient
  // upstream failure, already retried inside @larksuite/channel) arrives as the
  // fetch_failed sentinel. Feeding it to the agent would read as an empty
  // forward, so surface a recoverable hint and skip the run — the user can
  // resend once the upstream recovers.
  if (isForwardFetchFailed(emsg)) {
    log.warn('intake', 'forward-fetch-failed', {
      scope,
      msgId: emsg.messageId,
      chatType: emsg.chatType,
    });
    await sendForwardFetchFailedHint(channel, emsg.chatId, emsg.messageId).catch((err) =>
      log.warn('intake', 'forward-fetch-failed-hint-failed', { err: String(err) }),
    );
    return;
  }

  const commandProjectResolution = projectStore
    ? await projectStore.resolveScope(scope)
    : undefined;
  const commandProjectRoute = commandProjectResolution?.ok
    ? commandProjectResolution.route
    : undefined;
  const handled = await tryHandleCommand({
    channel,
    msg: emsg,
    scope,
    chatMode,
    sessions,
    workspaces,
    agent,
    activeRuns,
    sessionCatalog,
    sessionCatalogIdentity: await commandSessionCatalogIdentity({
      msg: emsg,
      scope,
      mode: chatMode,
      workspaces,
      controls,
      access: accessDecision,
      projectRoute: commandProjectRoute,
    }),
    runExecutor: executor,
    processPool: pool,
    controls,
    projectStore,
    projectRoute: commandProjectRoute,
    projectResolution: commandProjectResolution,
  });
  if (handled) {
    const dropped = pending.cancel(scope);
    log.info('intake', 'command', { scope, droppedPending: dropped.length });
    return;
  }

  // Codex 正在执行时，把新消息作为 steer 注入当前回合，而不是等它结束。
  // Claude 或回合尚未就绪时 steer 不可用，继续走原有 pending 队列。
  if (await trySteerActiveRun({ scope, msg: emsg, activeRuns, media, controls })) {
    await channel
      .send(
        msg.chatId,
        { markdown: '已并入当前任务，Codex 会继续处理。' },
        { replyTo: msg.messageId, ...(threadId ? { replyInThread: true } : {}) },
      )
      .catch((err) =>
        log.warn('intake', 'steer-ack-failed', { error: String(err) }),
      );
    return;
  }

  const queued = pending.tryPush(scope, emsg);
  if (!queued.accepted) {
    if (!overflowNotifiedScopes.has(scope)) {
      overflowNotifiedScopes.add(scope);
      await channel.send(
        msg.chatId,
        { markdown: `当前会话待处理消息已达到上限（${queued.size} 条），请稍后再发送。` },
        { replyTo: msg.messageId, ...(threadId ? { replyInThread: true } : {}) },
      ).catch((err) => log.warn('intake', 'queue-overflow-hint-failed', { error: String(err) }));
    }
    return;
  }
  log.info('intake', 'queued', { scope, queueSize: queued.size, debounceMs: DEBOUNCE_MS });
}

/**
 * 尝试把运行中的新消息注入 Codex 当前回合。
 *
 * 只有具备 steer 能力的 AgentRun 才会命中。附件复用 MediaCache 下载：
 * 图片作为 localImage 一起发送，其他附件路径写入 prompt 供 agent 读取。
 */
async function trySteerActiveRun(input: {
  scope: string;
  msg: NormalizedMessage;
  activeRuns: ActiveRuns;
  media: MediaCache;
  controls: Controls;
}): Promise<boolean> {
  const handle = input.activeRuns.get(input.scope);
  if (!handle || handle.interrupted || !handle.run.steer) return false;
  const text = input.msg.content.trim();
  if (!text && input.msg.resources.length === 0) return false;

  let attachments: LocalAttachment[] = [];
  if (input.msg.resources.length > 0) {
    try {
      attachments = await input.media.resolve(
        input.msg.resources.map((resource) => ({
          messageId: input.msg.messageId,
          resource,
        })),
        input.controls.profileConfig.attachments,
      );
    } catch (err) {
      log.warn('intake', 'steer-attachment-failed', {
        scope: input.scope,
        msgId: input.msg.messageId,
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  const accepted = attachments.filter((attachment) => attachment.decision === 'accepted');
  const images = accepted
    .filter((attachment) => attachment.kind === 'image')
    .map((attachment) => attachment.absPath);
  const promptText = text || (accepted.length > 0 ? '请看下面的附件。' : '');
  if (!promptText) return false;
  const sender = input.msg.senderName?.trim() || '用户';
  const prompt = buildAgentPrompt({
    context: {
      chatId: input.msg.chatId,
      chatType: input.msg.chatType,
      senderId: input.msg.senderId,
      ...(input.msg.senderName ? { senderName: input.msg.senderName } : {}),
      ...(input.msg.threadId ? { threadId: input.msg.threadId } : {}),
      source: 'im',
    },
    userInput: `[${sender}] ${promptText}`,
    attachments: accepted.map(toPromptAttachment),
  });
  try {
    await handle.run.steer({ prompt, ...(images.length > 0 ? { images } : {}) });
  } catch (err) {
    log.warn('intake', 'steer-failed', {
      scope: input.scope,
      msgId: input.msg.messageId,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  log.info('intake', 'steer', {
    scope: input.scope,
    msgId: input.msg.messageId,
    chars: prompt.length,
  });
  return true;
}

interface RunBatchDeps {
  channel: LarkChannel;
  executor: RunExecutor;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  /** 项目注册表，用于解析项目目录和角色 thread。 */
  projectStore?: ProjectStore;
  media: MediaCache;
  batch: NormalizedMessage[];
  controls: Controls;
  cotClient: CotClient;
  callbackAuth?: CallbackAuth;
  activePolicyFingerprints: Map<string, string>;
  lastRunModelByScope: Map<string, string>;
  scope: string;
  mode: ChatMode;
  pending: PendingQueue;
}

const THREAD_RECOVERY_MARKER = '[thread-writer-recovery]';

/** 解析当前 profile 实际使用的 Codex home。 */
function resolveCodexHome(controls: Controls): string {
  const configured = controls.profileConfig.codex?.codexHome;
  if (configured) return configured;
  if (controls.profileConfig.codex?.inheritCodexHome === false) {
    const appPaths = resolveAppPaths({
      rootDir: dirname(controls.configPath),
      profile: controls.profile,
    });
    return join(appPaths.profileDir, 'codex-home');
  }
  return join(homedir(), '.codex');
}

/**
 * 处理 Codex thread writer lock 冲突。
 *
 * 发生冲突时当前 thread 无法继续写入。这里会：
 * 1. 告诉用户发生了什么；
 * 2. 标记下一次运行创建全新 thread；
 * 3. 从旧 thread 的 rollout 读取最近 10 条对话；
 * 4. 把上下文 + 当前用户消息重新入队，让新 thread 接着处理。
 *
 * @returns true 表示已经接管错误处理，调用方不要再发通用失败回复。
 */
async function recoverFromThreadWriterConflict(input: {
  channel: LarkChannel;
  scope: string;
  batch: NormalizedMessage[];
  state: RunState;
  threadId?: string;
  cwdRealpath: string;
  policyFingerprint: string;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  controls: Controls;
  pending: PendingQueue;
  sendOpts: { replyTo: string; replyInThread?: boolean };
}): Promise<boolean> {
  if (input.controls.profileConfig.agentKind !== 'codex') return false;
  const error = input.state.terminal === 'error' ? input.state.errorMsg ?? '' : '';
  if (!/already has an active writer|thread-store conflict/i.test(error)) return false;
  const conflictThreadId =
    error.match(/thread\s+([0-9a-z-]+)\s+already has an active writer/i)?.[1] ??
    input.threadId;

  const last = input.batch[input.batch.length - 1];
  if (!last) return true;
  const alreadyRecovered = input.batch.some((message) =>
    message.content.includes(THREAD_RECOVERY_MARKER),
  );
  if (alreadyRecovered) {
    await input.channel
      .send(
        last.chatId,
        {
          markdown:
            '⚠️ 新会话仍然被另一个 Codex 进程占用。请停止调试进程，执行 `pnpm dev:clean` 后重新启动 bridge。',
        },
        input.sendOpts,
      )
      .catch((err) => log.warn('agent', 'thread-conflict-recovery-notice-failed', { err: String(err) }));
    return true;
  }

  // 先让下一次运行创建全新 thread；旧 thread 保留在 Codex rollout 里可查。
  input.sessions.markThreadClear(input.scope);
  input.sessionCatalog?.archiveActive({
    scopeId: input.scope,
    agentId: 'codex',
    cwdRealpath: input.cwdRealpath,
    policyFingerprint: input.policyFingerprint,
  });

  let recent: Awaited<ReturnType<typeof readRecentCodexThreadMessages>> = [];
  if (conflictThreadId) {
    try {
      recent = await readRecentCodexThreadMessages({
        codexHome: resolveCodexHome(input.controls),
        threadId: conflictThreadId,
        limit: 10,
      });
    } catch (err) {
      log.warn('agent', 'thread-conflict-history-read-failed', {
        threadId: conflictThreadId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const currentText = input.batch
    .map((message) => message.content.trim())
    .filter(Boolean)
    .join('\n\n');
  const history = recent
    .map((message) => `${message.role === 'user' ? '用户' : '助手'}：${message.text}`)
    .join('\n\n');
  const boundedHistory =
    history.length > 20_000 ? `（较早历史已截断）\n${history.slice(-20_000)}` : history;
  const context = [
    THREAD_RECOVERY_MARKER,
    '上一个 Codex thread 被其他进程占用，系统已自动开启新会话。',
    boundedHistory
      ? `以下是原 thread 最近 ${recent.length} 条对话，请作为上下文继续：\n\n${boundedHistory}`
      : '没有读取到旧 thread 的历史消息，请仅根据当前用户消息继续。',
    `当前用户消息：\n${currentText}`,
  ].join('\n\n');

  const synthetic: NormalizedMessage = {
    messageId: last.messageId,
    chatId: last.chatId,
    chatType: last.chatType,
    ...(last.threadId ? { threadId: last.threadId } : {}),
    senderId: last.senderId,
    senderName: last.senderName,
    content: context,
    rawContentType: 'text',
    resources: input.batch.flatMap((message) => message.resources),
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    createTime: Date.now(),
  };
  const queued = input.pending.tryPush(input.scope, synthetic);

  const notice = queued.accepted
    ? `⚠️ 当前 Codex thread 被另一个 Codex 进程占用（常见于调试重启后残留的 app-server）。\n\n` +
      (recent.length > 0
        ? `已自动切换到新会话，并用最近 ${recent.length} 条对话作为上下文重新发起本次请求。`
        : '已自动切换到新会话，并重新发起本次请求（旧 thread 历史未能读取）。')
    : '⚠️ 当前 Codex thread 被另一个 Codex 进程占用，且自动恢复队列已满。请稍后重新发送消息。';
  await input.channel
    .send(last.chatId, { markdown: notice }, input.sendOpts)
    .catch((err) => log.warn('agent', 'thread-conflict-recovery-notice-failed', { err: String(err) }));
  log.info('agent', 'thread-conflict-recovered', {
    scope: input.scope,
    threadId: conflictThreadId,
    historyMessages: recent.length,
    queued: queued.accepted,
  });
  return true;
}

async function runAgentBatch(deps: RunBatchDeps): Promise<void> {
  const {
    channel,
    executor,
    sessions,
    sessionCatalog,
    workspaces,
    projectStore,
    media,
    batch,
    controls,
    cotClient,
    callbackAuth,
    activePolicyFingerprints,
    lastRunModelByScope,
    scope,
    mode,
    pending,
  } = deps;
  if (batch.length === 0) return;
  const firstMsg = batch[0];
  const lastMsg = batch[batch.length - 1];
  if (!firstMsg || !lastMsg) return;
  const chatId = firstMsg.chatId;
  const threadId = firstMsg.threadId;

  const projectResolution = projectStore
    ? await projectStore.resolveScope(scope)
    : { ok: true as const };
  if (!projectResolution.ok) {
    await channel.send(
      firstMsg.chatId,
      { markdown: projectResolution.userVisible },
      {
        replyTo: lastMsg.messageId,
        ...(mode === 'topic' && threadId ? { replyInThread: true } : {}),
      },
    );
    return;
  }
  const projectRoute: ProjectRoute | undefined = projectResolution.route;
  if (projectStore && mode !== 'p2p' && !projectRoute) {
    await channel.send(
      firstMsg.chatId,
      {
        markdown:
          '当前群尚未绑定项目，普通消息不会启动 Codex。请管理员执行 `/project bind <项目名>`。',
      },
      {
        replyTo: lastMsg.messageId,
        ...(mode === 'topic' && threadId ? { replyInThread: true } : {}),
      },
    );
    return;
  }

  const resourceItems = batch.flatMap((m) =>
    m.resources.map((r) => ({ messageId: m.messageId, resource: r })),
  );
  const attachments = await media.resolve(resourceItems, controls.profileConfig.attachments);
  if (attachments.length > 0) {
    log.info('media', 'resolved', { count: attachments.length });
    for (const attachment of attachments) {
      log.info('attachment', 'decision', {
        decision: attachment.decision,
        kind: attachment.kind,
        hash: attachment.hash,
        size: attachment.size,
        sourceMessageId: attachment.sourceMessageId,
        reason: attachment.rejectionReason,
      });
    }
  }

  // Collect any reply-quote targets in the batch. Dedup so the same target
  // quoted by multiple messages in one batch only fetches once. Filter out
  // ids that are themselves in the batch — those are already in the prompt.
  const batchIds = new Set(batch.map((m) => m.messageId));
  const quoteTargets = [
    ...new Set(
      batch
        .map((m) => replyQuoteTargetForMessage(m, mode))
        .filter((id): id is string => Boolean(id) && !batchIds.has(id!)),
    ),
  ];
  const quotes: QuotedContext[] = [];
  for (const targetId of quoteTargets) {
    const q = await fetchQuotedContext(channel, targetId);
    if (q) {
      quotes.push(q);
      log.info('quote', 'fetched', {
        messageId: targetId,
        type: q.rawContentType,
        contentChars: q.content.length,
      });
    }
  }

  // Topic upstream context. When the bot is pulled into a topic for the FIRST
  // time (no session yet for this scope), the topic's earlier messages — the
  // root question that may never have @-mentioned the bot, plus prior replies —
  // live nowhere the agent can see them. Fetch them so it isn't blind to what
  // the user is pointing at. An already-engaged topic keeps that history in its
  // resumed session, so we skip the fetch there.
  let topicContext: QuotedContext[] = [];
  if (mode === 'topic' && threadId && !sessions.getRaw(scope)) {
    const exclude = new Set([...batchIds, ...quoteTargets]);
    topicContext = await fetchTopicContext(channel, threadId, {
      maxMessages: 40,
      excludeIds: exclude,
    });
    if (topicContext.length > 0) {
      log.info('topic', 'context-fetched', {
        scope,
        threadId,
        count: topicContext.length,
      });
    }
  }

  // Detect a model switch since this scope's last run. When resuming an
  // existing conversation the transcript still claims the old model, so tell
  // the (now-switched) agent its model changed — otherwise it keeps echoing
  // the previously-announced model. Only fires when a prior model was seen
  // for this scope (never on the first run) and the selection actually
  // changed. `requestedModel` (the `--model` value, or undefined for default)
  // is reused below to log requested-vs-actual against the init event.
  const agentKind = controls.profileConfig.agentKind;
  const modelPref = controls.profileConfig.preferences.model;
  const modelSelection = normalizeModelSelection(agentKind, modelPref);
  const requestedModel = resolveModelArg(agentKind, modelPref);
  const prevModel = lastRunModelByScope.get(scope);
  const modelSwitched = prevModel !== undefined && prevModel !== modelSelection;
  lastRunModelByScope.set(scope, modelSelection);
  const extraInstructions = modelSwitched
    ? [
        `用户刚把本会话使用的模型切换为「${modelLabel(agentKind, modelPref)}」。` +
          '之前的对话里可能提到别的模型,请以当前模型为准;若被问到你用的是什么模型,据此回答。',
      ]
    : undefined;

  const prompt = buildPrompt(
    batch,
    attachments,
    quotes,
    topicContext,
    channel.botIdentity,
    extraInstructions,
  );
  const maxPromptChars = getMaxPromptChars(controls.cfg);
  if (prompt.length > maxPromptChars) {
    log.warn('prompt', 'too-large', { scope, chars: prompt.length, maxPromptChars });
    await channel.send(
      chatId,
      { markdown: `本次请求内容过长（${prompt.length} 字符），当前上限为 ${maxPromptChars}。请拆分任务后重试。` },
      { replyTo: lastMsg.messageId, ...(mode === 'topic' && threadId ? { replyInThread: true } : {}) },
    );
    return;
  }
  log.info('prompt', 'built', {
    promptChars: prompt.length,
    quotes: quotes.length,
    topicContext: topicContext.length,
    ...(modelSwitched ? { modelSwitchedTo: modelSelection } : {}),
  });

  // For topic groups: thread the reply so it lands in the same topic as the
  // user's message. Otherwise the SDK posts at top level and the user's
  // topic discussion breaks visually.
  const sendOpts = {
    replyTo: lastMsg.messageId,
    ...(mode === 'topic' && threadId ? { replyInThread: true } : {}),
  };
  log.info('flush', 'reply-target', {
    scope,
    mode,
    chatId,
    threadId,
    replyTo: sendOpts.replyTo,
    replyInThread: sendOpts.replyInThread === true,
  });

  const accessDecision =
    firstMsg.chatType === 'p2p'
      ? canUseDm(controls.profileConfig, controls, firstMsg.senderId)
      : canUseGroup(controls.profileConfig, controls, firstMsg.chatId, firstMsg.senderId);
  const scopeContext: ScopeContext = {
    source: 'im',
    chatId,
    actorId: firstMsg.senderId,
    ...(threadId ? { threadId } : {}),
  };
  const capability =
    controls.profileConfig.agentKind === 'codex'
      ? codexCapability(controls.profileConfig)
      : claudeCapability(controls.profileConfig);
  const flow = await startRunFlow({
    scopeId: scope,
    scope: scopeContext,
    prompt,
    attachments: attachments.map(toPolicyAttachment),
    access: accessDecision,
    capability,
    profileConfig: controls.profileConfig,
    sessions,
    sessionCatalog,
    workspaces,
    executor,
    projectRoute,
    projectStore,
    now: Date.now(),
    stopGraceMs: getAgentStopGraceMs(controls.cfg),
    observability: {
      profile: controls.profile,
      agent: capability.agentId,
      source: 'im',
      stage: 'submit',
    },
  });
  if (!flow.ok) {
    log.info('run-flow', 'rejected', { scope, code: flow.rejectReason.code });
    log.warn('policy', 'denied', {
      scope,
      source: 'im',
      code: flow.rejectReason.code,
    });
    await channel.send(chatId, { markdown: flow.rejectReason.userVisible }, sendOpts);
    return;
  }

  const { execution, cwdRealpath: cwd } = flow;
  activePolicyFingerprints.set(scope, flow.policy.policyFingerprint);
  const handle = execution.handle;
  const eventStream = execution.subscribe();
  if (flow.resumeFrom) {
    log.info('session', 'resume', { sessionId: flow.resumeFrom, cwd });
  } else {
    log.info('session', 'fresh', { cwd });
  }
  const recordSession = (evt: AgentEvent): void => {
    recordRunSessionEvent({
      scopeId: scope,
      sessions,
      sessionCatalog,
      capability,
      policy: flow.policy,
      event: evt,
      projectRoute,
      projectStore,
      // 只有“新建 thread 且继承上次 /model 选择”时，才把 model/effort
      // 固定到 catalog；null 表示显式默认，避免第二次运行回落到 profile。
      ...(flow.inheritModelSelection
        ? { model: flow.model ?? null, reasoningEffort: flow.reasoningEffort ?? null }
        : {}),
    });
    if (evt.type === 'system' && evt.sessionId) {
      log.info('session', 'set', { sessionId: evt.sessionId });
    }
    // Ground truth for "which model is actually running": claude reports the
    // model it loaded in its init event. Logging requested-vs-actual reveals
    // whether the --model pin took effect or claude silently fell back (e.g.
    // an id this claude build/account doesn't recognize).
    if (evt.type === 'system' && evt.model) {
      log.info('session', 'model', {
        requested: requestedModel ?? 'default',
        actual: evt.model,
      });
    }
    if (evt.type === 'system' && evt.threadId) {
      log.info('session', 'set-thread', { threadId: evt.threadId });
    }
  };
  const recordSummary = (state: RunState): void => {
    recordRunSummary({
      scopeId: scope,
      sessions,
      sessionCatalog,
      capability,
      policy: flow.policy,
      summary: summarizeRunState(state),
      projectRoute,
      projectStore,
    });
  };

  // Resolve idle-timeout for this run: scope override (on SessionEntry) wins
  // over global default (preferences). 0 / undefined = no watchdog.
  const scopeOverride = sessions.getIdleTimeoutMinutes(scope);
  const idleTimeoutMs =
    scopeOverride !== undefined
      ? scopeOverride > 0
        ? scopeOverride * 60_000
        : undefined
      : getRunIdleTimeoutMs(controls.cfg);
  if (idleTimeoutMs) {
    log.info('flush', 'idle-watchdog', { idleTimeoutMs });
  }

  const replyMode = getMessageReplyMode(controls.cfg);
  const outputBudget = (): number => getMaxOutputChars(controls.cfg);
  log.info('flush', 'reply-mode', { mode: replyMode });
  const cotMessages = getCotMessages(controls.cfg);
  const cotEnabled = cotMessages !== 'off';

  // Re-read prefs on every flush so toggling /config mid-stream takes
  // effect immediately. Cheap object lookups, no allocation when on.
  const filterForPrefs = (state: RunState): RunState => {
    if (getShowToolCalls(controls.cfg)) return state;
    return { ...state, blocks: state.blocks.filter((b) => b.kind !== 'tool') };
  };
  // 流式阶段只展示文字输出；工具调用等过程细节留给最终总结卡片。
  // 这样进度流不会因为连续工具调用而刷屏，结束后的总结仍保留完整信息。
  const filterForStream = (state: RunState): RunState =>
    state.blocks.some((b) => b.kind === 'tool')
      ? { ...state, blocks: state.blocks.filter((b) => b.kind !== 'tool') }
      : state;
  const cardRenderOptions = callbackAuth
    ? {
        signCallback: (action: string) =>
          callbackAuth.sign({
            runId: execution.runId,
            scope,
            chatId,
            operatorOpenId: firstMsg.senderId,
            action,
            policyFingerprint: flow.policy.policyFingerprint,
            ttlMs: 24 * 60 * 60 * 1000,
          }),
      }
    : {};

  try {
    if (cotEnabled) {
      const cotPublisher = new CotPublisher({
        client: cotClient,
        chatId,
        // The CoT bubble follows this origin message's thread. In a topic the
        // triggering message is itself in-topic, so the bubble lands in the
        // topic; message_cot has no thread_id receive type, so origin is the
        // only lever we have (see CotClient.create).
        originMessageId: lastMsg.messageId,
        runId: execution.runId,
        scope,
        inputPreview: lastMsg.content,
      });
      await cotPublisher.start();
      if (!cotPublisher.disabled) {
        const cotDone = consumeCotEvents(execution.subscribe(), cotPublisher, {
          detail: cotMessages,
        });
        const finalState = await processAgentStream(
          handle,
          eventStream,
          scope,
          idleTimeoutMs,
          recordSession,
          recordSummary,
          outputBudget,
          async () => {},
        );
        await cotDone;
        if (cotPublisher.degradedReason) {
          await sendCotDegradedNotice({
            channel,
            chatId,
            scope,
            sendOpts,
            reason: cotPublisher.degradedReason,
          });
        }
        if (
          await recoverFromThreadWriterConflict({
            channel,
            scope,
            batch,
            state: finalState,
            threadId: flow.resumeFrom,
            cwdRealpath: flow.policy.cwdRealpath,
            policyFingerprint: flow.policy.policyFingerprint,
            sessions,
            sessionCatalog,
            controls,
            pending,
            sendOpts,
          })
        ) {
          return;
        }
        await sendFinalReply({
          channel,
          chatId,
          scope,
          state: finalAnswerOnlyState(finalState),
          replyMode,
          sendOpts,
          cardRenderOptions,
        });
        return;
      }
      log.warn('cot', 'fallback-existing-reply', { reason: 'create-disabled' });
    }

    if (replyMode === 'card') {
      let latestState: RunState = initialState;
      let producerStarted = false;
      let cardCtrl:
        | { update(next: object | ((current: object) => object)): Promise<void> }
        | undefined;
      const progress = createLazyProgressStream(scope, replyMode, () =>
        channel.stream(
          chatId,
          {
            card: {
              initial: renderCard(filterForStream(initialState), cardRenderOptions),
              producer: async (ctrl) => {
                producerStarted = true;
                if (progress.abandoned()) return;
                cardCtrl = ctrl;
                await ctrl.update(renderCard(filterForStream(latestState), cardRenderOptions));
                await renderDone;
              },
            },
          },
          sendOpts,
        ),
      );
      const renderDone = processAgentStream(
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        recordSummary,
        outputBudget,
        async (state) => {
          latestState = state;
          if (shouldOpenProgressStream(filterForStream(state))) progress.ensureOpen();
          if (cardCtrl) {
            await cardCtrl.update(renderCard(filterForStream(state), cardRenderOptions));
          }
        },
      );
      try {
        await awaitRenderAwareStream({
          mode: replyMode,
          progress,
          renderDone,
          producerStarted: () => producerStarted,
          fallback: async (state) => {
            if (controls.profileConfig.agentKind === 'codex') return;
            if (renderText(filterForStream(state)).trim() === '') return;
            await channel.send(
              chatId,
              { card: renderCard(filterForStream(state), cardRenderOptions) },
              sendOpts,
            );
          },
        });
      } catch (err) {
        if (controls.profileConfig.agentKind !== 'codex') throw err;
        log.fail('stream', err, { mode: replyMode, step: 'progress-stream' });
      }
      await recallIfEmptyStreamedReply(channel, progress, filterForStream(latestState), scope);
      if (controls.profileConfig.agentKind === 'codex') {
        if (
          await recoverFromThreadWriterConflict({
            channel,
            scope,
            batch,
            state: latestState,
            threadId: flow.resumeFrom,
            cwdRealpath: flow.policy.cwdRealpath,
            policyFingerprint: flow.policy.policyFingerprint,
            sessions,
            sessionCatalog,
            controls,
            pending,
            sendOpts,
          })
        ) {
          return;
        }
        await sendFinalReply({
          channel,
          chatId,
          scope,
          state: finalReplyState(progress, filterForPrefs(latestState)),
          replyMode,
          sendOpts,
          cardRenderOptions,
          previousBody:
            progress.opened() && !progress.abandoned()
              ? renderText(filterForStream(latestState))
              : undefined,
        });
      }
    } else if (replyMode === 'markdown') {
      let latestState: RunState = initialState;
      let producerStarted = false;
      let markdownCtrl: { setContent(markdown: string): Promise<void> } | undefined;
      const progress = createLazyProgressStream(scope, replyMode, () =>
        channel.stream(
          chatId,
          {
            markdown: async (ctrl) => {
              producerStarted = true;
              if (progress.abandoned()) return;
              markdownCtrl = ctrl;
              await ctrl.setContent(renderText(filterForStream(latestState)));
              await renderDone;
            },
          },
          sendOpts,
        ),
      );
      const renderDone = processAgentStream(
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        recordSummary,
        outputBudget,
        async (state) => {
          latestState = state;
          if (shouldOpenProgressStream(filterForStream(state))) progress.ensureOpen();
          if (markdownCtrl) {
            await markdownCtrl.setContent(renderText(filterForStream(state)));
          }
        },
      );
      try {
        await awaitRenderAwareStream({
          mode: replyMode,
          progress,
          renderDone,
          producerStarted: () => producerStarted,
          fallback: async (state) => {
            if (controls.profileConfig.agentKind === 'codex') return;
            const body = renderText(filterForStream(state));
            if (body.trim()) {
              await channel.send(chatId, { markdown: body }, sendOpts);
            }
          },
        });
      } catch (err) {
        if (controls.profileConfig.agentKind !== 'codex') throw err;
        log.fail('stream', err, { mode: replyMode, step: 'progress-stream' });
      }
      await recallIfEmptyStreamedReply(channel, progress, filterForStream(latestState), scope);
      if (controls.profileConfig.agentKind === 'codex') {
        if (
          await recoverFromThreadWriterConflict({
            channel,
            scope,
            batch,
            state: latestState,
            threadId: flow.resumeFrom,
            cwdRealpath: flow.policy.cwdRealpath,
            policyFingerprint: flow.policy.policyFingerprint,
            sessions,
            sessionCatalog,
            controls,
            pending,
            sendOpts,
          })
        ) {
          return;
        }
        await sendFinalReply({
          channel,
          chatId,
          scope,
          state: finalReplyState(progress, filterForPrefs(latestState)),
          replyMode,
          sendOpts,
          cardRenderOptions,
          previousBody:
            progress.opened() && !progress.abandoned()
              ? renderText(filterForStream(latestState))
              : undefined,
        });
      }
    } else {
      // text mode: drain the agent stream without sending anything during
      // the run, then post the final rendered text once as a plain markdown
      // (msg_type=post) message — no card, no streaming, no typewriter.
      const finalState = await processAgentStream(
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        recordSummary,
        outputBudget,
        async () => {},
      );
      if (
        await recoverFromThreadWriterConflict({
          channel,
          scope,
          batch,
          state: finalState,
          threadId: flow.resumeFrom,
          cwdRealpath: flow.policy.cwdRealpath,
          policyFingerprint: flow.policy.policyFingerprint,
          sessions,
          sessionCatalog,
          controls,
          pending,
          sendOpts,
        })
      ) {
        return;
      }
      await sendFinalReply({
        channel,
        chatId,
        scope,
        state:
          controls.profileConfig.agentKind === 'codex'
            ? finalAnswerOnlyState(filterForPrefs(finalState))
            : filterForPrefs(finalState),
        replyMode,
        sendOpts,
        cardRenderOptions,
      });
    }
  } catch (err) {
    log.fail('stream', err);
  } finally {
    activePolicyFingerprints.delete(scope);
  }
}

interface LazyProgressStream {
  /**
   * Mirrors the underlying `channel.stream(...)` promise, and stays pending
   * forever while no stream has been opened — so callers can race it against
   * the render loop exactly as if the stream had been created up front.
   */
  readonly settled: Promise<unknown>;
  opened(): boolean;
  ensureOpen(): void;
  /**
   * True once the reply went out without this stream. A producer that starts
   * after that must render nothing, or the user gets the same answer twice.
   */
  abandoned(): boolean;
  abandon(): void;
}

/**
 * Wrap a progress stream so the user-visible message is only created once the
 * run has something worth showing (see `shouldOpenProgressStream`).
 *
 * The SDK starts a stream eagerly: `channel.stream(...)` sends a card before
 * the producer runs, and finishes it with a "(no content)" placeholder when the
 * producer never supplied any text. A Codex round that only produces a final
 * answer (delivered separately by `sendFinalReply`) used to hit exactly that:
 * an empty card sat in the chat for seconds until `recall-empty` cleaned it up.
 */
function createLazyProgressStream(
  scope: string,
  mode: 'card' | 'markdown',
  open: () => Promise<unknown>,
): LazyProgressStream {
  let stream: Promise<unknown> | undefined;
  let givenUp = false;
  let settle!: (result: Promise<unknown>) => void;
  const settled = new Promise<unknown>((resolve, reject) => {
    settle = (result) => {
      result.then(resolve, reject);
    };
  });
  return {
    settled,
    opened: () => stream !== undefined,
    ensureOpen: () => {
      if (stream) return;
      log.info('outbound', 'progress-stream-open', { scope, mode });
      stream = open();
      settle(stream);
    },
    abandoned: () => givenUp,
    abandon: () => {
      givenUp = true;
    },
  };
}

/**
 * Is there anything in this state that will still be on screen when the run
 * ends? Footer status lines ("正在思考…") don't count: the terminal event drops
 * them, so a stream opened for a footer alone can still finish empty — which is
 * the placeholder-then-recall churn we're avoiding.
 *
 * Terminal states don't count either. By then the stream has nothing left to
 * stream, and whatever the run produced goes out as a normal reply
 * (`sendFinalReply`, or the stream fallback) instead of a card that would be
 * created only to be finished a moment later.
 *
 * `state` must already be `filterForStream`-projected, and emptiness is measured
 * with `renderText` in both reply modes so it matches the rule
 * `recallIfEmptyStreamedReply` applies: a stream we open is one that survives.
 */
function shouldOpenProgressStream(state: RunState): boolean {
  if (state.terminal !== 'running') return false;
  return renderText({ ...state, footer: null }).trim() !== '';
}

/**
 * What Codex's dedicated final reply may carry, given what the progress stream
 * already put on screen.
 *
 * `finalAnswerOnlyState` falls back to the run's text blocks when Codex held
 * nothing back for the end — correct where nothing was streamed (CoT, text
 * mode, a stream we gave up on), but those blocks are already visible once a
 * stream rendered them, and repeating them posts the same words a second time.
 * Codex leaves the answer in `blocks` more often than it looks: any abnormal
 * turn end (`turn.failed`, or the process exiting before `turn.completed`)
 * flushes the pending message as text instead of `final_text`.
 *
 * Terminal notices are dropped for the same reason — the stream rendered them.
 */
function finalReplyState(progress: LazyProgressStream, state: RunState): RunState {
  if (!progress.opened() || progress.abandoned()) return finalAnswerOnlyState(state);
  return {
    ...state,
    blocks: state.finalText ? [{ kind: 'text', content: state.finalText, streaming: false }] : [],
    reasoning: { content: '', active: false },
    footer: null,
    terminal: 'done',
    errorMsg: undefined,
  };
}

/**
 * Backstop for a progress stream that was opened on real content and still
 * ended up empty — e.g. `/config` hiding tool calls mid-run, which retroactively
 * empties a tool-only render. The SDK fills such a card with its "(no content)"
 * placeholder, so recall it instead of leaving noise in the chat.
 *
 * `finalState` must already be `filterForStream`-projected (what the live
 * progress stream shows; tool calls are intentionally hidden there).
 */
async function recallIfEmptyStreamedReply(
  channel: LarkChannel,
  progress: LazyProgressStream,
  finalState: RunState,
  scope: string,
): Promise<void> {
  if (!progress.opened()) return;
  // An abandoned stream renders nothing, so whatever message it eventually
  // posts is empty by construction. It is still in flight (that is why we gave
  // up on it), so clean up in the background instead of blocking the run on it.
  if (progress.abandoned()) {
    void progress.settled.then(
      (result) => recallStreamedMessage(channel, result, scope),
      () => {},
    );
    return;
  }
  if (renderText(finalState).trim() !== '') return;
  const result = await progress.settled.catch(() => undefined);
  await recallStreamedMessage(channel, result, scope);
}

async function recallStreamedMessage(
  channel: LarkChannel,
  streamResult: unknown,
  scope: string,
): Promise<void> {
  const messageId = (streamResult as { messageId?: string } | undefined)?.messageId;
  if (!messageId) return;
  try {
    await channel.recallMessage(messageId);
    log.info('outbound', 'recall-empty', { scope, messageId });
  } catch (err) {
    log.warn('outbound', 'recall-empty-failed', {
      scope,
      messageId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

async function sendFinalReply(input: {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  state: RunState;
  replyMode: ReturnType<typeof getMessageReplyMode>;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  cardRenderOptions: { signCallback?: (action: string) => string };
  /** 已经通过流式消息展示过的正文；内容相同则不再发第二条。 */
  previousBody?: string;
}): Promise<void> {
  const body = renderText(input.state);

  // Nothing deliverable to send (agent produced no text on a clean finish;
  // error/interrupt/timeout keep `body` non-empty via their notices). Skip
  // rather than post an empty card that renders as "(no content)".
  if (!body.trim()) {
    log.info('outbound', 'skip-empty', { scope: input.scope, mode: input.replyMode });
    return;
  }

  // Codex 有时会把已经流式输出过的全文再作为 final_text 返回一遍。
  // 两段正文完全一致时保留流式消息，不再重复发总结。
  if (
    input.previousBody !== undefined &&
    normalizeReplyBody(input.previousBody) === normalizeReplyBody(body)
  ) {
    log.info('outbound', 'skip-duplicate-final', {
      scope: input.scope,
      mode: input.replyMode,
      chars: body.length,
    });
    return;
  }

  if (input.replyMode === 'card') {
    const result = await input.channel.send(
      input.chatId,
      { card: renderCard(input.state, input.cardRenderOptions) },
      input.sendOpts,
    );
    requireMessageReceipt(result, 'card');
    log.info('outbound', 'sent', outboundLogFields(input, 'card', body, result));
  } else if (input.replyMode === 'markdown') {
    if (body.trim()) {
      const result = await input.channel.send(
        input.chatId,
        { markdown: body },
        input.sendOpts,
      );
      requireMessageReceipt(result, 'markdown');
      log.info('outbound', 'sent', outboundLogFields(input, 'markdown', body, result));
    }
  } else if (body.trim()) {
    const result = await input.channel.send(
      input.chatId,
      { markdown: body },
      input.sendOpts,
    );
    requireMessageReceipt(result, 'text');
    log.info('outbound', 'sent', outboundLogFields(input, 'text', body, result));
  }
}

/** 比较两条回复正文时统一换行和首尾空白。 */
function normalizeReplyBody(value: string): string {
  return value.replace(/\r\n/g, '\n').trim();
}

function requireMessageReceipt(result: { messageId?: string }, type: string): void {
  if (!result.messageId?.trim()) {
    throw new Error(`final ${type} reply missing message receipt`);
  }
}

async function sendCotDegradedNotice(input: {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  reason: string;
}): Promise<void> {
  log.warn('cot', 'degraded', {
    scope: input.scope,
    reason: input.reason,
    replyInThread: input.sendOpts.replyInThread === true,
  });
  try {
    await input.channel.send(
      input.chatId,
      { markdown: 'COT 过程消息更新失败，已停止展示过程；最终答案仍会继续发送。' },
      input.sendOpts,
    );
  } catch (err) {
    log.warn('cot', 'degraded-notice-failed', {
      scope: input.scope,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function outboundLogFields(
  input: {
    scope?: string;
    replyMode: ReturnType<typeof getMessageReplyMode>;
    sendOpts?: { replyTo?: string; replyInThread?: boolean };
  },
  type: string,
  body: string,
  result?: { messageId?: string },
): Record<string, unknown> {
  return {
    type,
    scope: input.scope,
    mode: input.replyMode,
    chars: body.length,
    messageId: result?.messageId,
    replyTo: input.sendOpts?.replyTo,
    replyInThread: input.sendOpts?.replyInThread === true,
  };
}

/**
 * 将运行状态压缩为可持久化的短摘要。
 *
 * 优先保留 Codex 的最终回答；没有最终回答时保留已经输出的文本和终止
 * 状态。摘要用于重启后的诊断，不应成为完整会话历史或敏感输出的副本。
 */
function summarizeRunState(state: RunState): string {
  const terminal =
    state.terminal === 'done'
      ? '已完成'
      : state.terminal === 'interrupted'
        ? '已中断'
        : state.terminal === 'idle_timeout'
          ? '已超时'
          : state.terminal === 'error'
            ? '失败'
            : '未完成';
  const answer = state.finalText?.trim() || renderText({ ...state, footer: null }).trim();
  const body = answer || state.errorMsg?.trim() || '无可见输出';
  return `状态：${terminal}；${body}`.slice(0, 1_000);
}

/**
 * 限制单次运行保留在内存和飞书输出状态中的字符数。
 *
 * 最终回答优先于过程文本，过程中的工具输出和思考内容共享同一预算，
 * 防止长命令输出或异常代理无限追加字符串并拖垮桥接器。
 */
function limitRunStateOutput(state: RunState, maxChars: number): RunState {
  let remaining = Math.max(1_024, Math.floor(maxChars));
  const take = (value: string): string => {
    if (value.length <= remaining) {
      remaining -= value.length;
      return value;
    }
    if (remaining <= 1) {
      remaining = 0;
      return '';
    }
    const result = `${value.slice(0, remaining - 1)}…`;
    remaining = 0;
    return result;
  };

  const finalText = state.finalText === undefined ? undefined : take(state.finalText);
  const blocks = state.blocks.map((block) => {
    if (block.kind === 'text') {
      return { ...block, content: take(block.content) };
    }
    return {
      ...block,
      tool: {
        ...block.tool,
        ...(block.tool.output !== undefined ? { output: take(block.tool.output) } : {}),
      },
    };
  });
  const reasoning = {
    ...state.reasoning,
    content: take(state.reasoning.content),
  };
  const errorMsg = state.errorMsg === undefined ? undefined : take(state.errorMsg);

  const limited = {
    ...state,
    blocks,
    reasoning,
    ...(finalText !== undefined ? { finalText } : {}),
    ...(errorMsg !== undefined ? { errorMsg } : {}),
  };
  const visibleLimited = fitVisibleTextBudget(limited, remaining + consumedOutputChars(limited));
  return fitRenderedCardToolBudget(visibleLimited, Math.max(1_024, Math.floor(maxChars)));
}

/** 统计已经写入运行状态的输出字段字符数。 */
function consumedOutputChars(state: RunState): number {
  return (
    (state.finalText?.length ?? 0) +
    state.blocks.reduce(
      (total, block) =>
        total +
        (block.kind === 'text' ? block.content.length : block.tool.output?.length ?? 0),
      0,
    ) +
    state.reasoning.content.length +
    (state.errorMsg?.length ?? 0)
  );
}

/**
 * 让最终渲染文本也服从输出预算。
 *
 * 状态字段预算不包含 markdown 页脚、错误提示和工具摘要等渲染结构，
 * 因此必须在状态截断后再次检查 renderText。只裁剪可见文本或移除过多
 * 工具摘要，不改变 Codex 最终回答字段，避免发送内容突破配置上限。
 */
function fitVisibleTextBudget(state: RunState, maxChars: number): RunState {
  let next = state;
  const budget = Math.max(1_024, Math.floor(maxChars));
  if (renderText(next).length <= budget) return next;

  const blocks = [...next.blocks];
  for (let index = blocks.length - 1; index >= 0 && renderText(next).length > budget; index -= 1) {
    const block = blocks[index];
    if (!block || block.kind !== 'text' || !block.content) continue;
    const excess = renderText(next).length - budget;
    const targetLength = Math.max(0, block.content.length - excess);
    blocks[index] = { ...block, content: clipOutput(block.content, targetLength) };
    next = { ...next, blocks };
  }

  for (let index = blocks.length - 1; index >= 0 && renderText(next).length > budget; index -= 1) {
    if (blocks[index]?.kind !== 'tool') continue;
    blocks.splice(index, 1);
    next = { ...next, blocks };
  }

  if (next.errorMsg && renderText(next).length > budget) {
    const excess = renderText(next).length - budget;
    next = {
      ...next,
      errorMsg: clipOutput(next.errorMsg, Math.max(0, next.errorMsg.length - excess)),
    };
  }
  return next;
}

/** 将单个输出字段截断到指定长度，并尽量保留开头上下文。 */
function clipOutput(value: string, maxChars: number): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (value.length <= limit) return value;
  if (limit <= 1) return limit === 1 ? '…' : '';
  return `${value.slice(0, limit - 1)}…`;
}

/**
 * 让卡片工具面板的格式化文本服从同一字符预算。
 *
 * 工具输出在卡片中会附加标题、代码围栏和错误标记，原始字段长度即使
 * 未超限，渲染后的 markdown 仍可能超限。逐个工具使用二分搜索，保留
 * 当前预算允许的最长输出，并避免为固定格式预留不准确的魔数。
 */
function fitRenderedCardToolBudget(state: RunState, maxChars: number): RunState {
  let next = state;
  const budget = Math.max(1_024, Math.floor(maxChars));
  for (let index = 0; index < next.blocks.length; index += 1) {
    const block = next.blocks[index];
    if (block?.kind !== 'tool' || block.tool.output === undefined) continue;
    const original = block.tool.output;
    if (maxCardTextFieldLength(next) <= budget) break;
    let low = 0;
    let high = original.length;
    let best = '';
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidateBlocks = [...next.blocks];
      candidateBlocks[index] = {
        ...block,
        tool: { ...block.tool, output: clipOutput(original, middle) },
      };
      const candidate = { ...next, blocks: candidateBlocks };
      if (maxCardTextFieldLength(candidate) <= budget) {
        const candidateBlock = candidateBlocks[index];
        best = candidateBlock?.kind === 'tool' ? candidateBlock.tool.output ?? '' : '';
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    const updatedBlocks = [...next.blocks];
    updatedBlocks[index] = {
      ...block,
      tool: { ...block.tool, output: best },
    };
    next = { ...next, blocks: updatedBlocks };
  }
  return next;
}

/** 取得卡片所有可见字符串字段的最大长度。 */
function maxCardTextFieldLength(state: RunState): number {
  return maxTextFieldLength(renderCard(state));
}

/** 递归计算任意卡片对象中的最长字符串字段。 */
function maxTextFieldLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) {
    let maximum = 0;
    for (const item of value) maximum = Math.max(maximum, maxTextFieldLength(item));
    return maximum;
  }
  if (!value || typeof value !== 'object') return 0;
  let maximum = 0;
  for (const item of Object.values(value as Record<string, unknown>)) {
    maximum = Math.max(maximum, maxTextFieldLength(item));
  }
  return maximum;
}

/**
 * Drive the agent's event stream into a stateful RunState, calling `flush`
 * on every state transition. Used by both card and markdown reply modes —
 * the only difference between the two is what `flush` does with the state.
 */
async function processAgentStream(
  handle: RunHandle,
  events: AsyncIterable<AgentEvent>,
  scope: string,
  idleTimeoutMs: number | undefined,
  recordSession: (event: AgentEvent) => void,
  recordSummary: (state: RunState) => void,
  outputBudget: () => number,
  flush: (state: RunState) => Promise<void>,
): Promise<RunState> {
  const runStart = Date.now();
  let state: RunState = initialState;

  // Idle watchdog: claude going silent for `idleTimeoutMs` is treated as
  // "presumed hung", we stop() and surface a timeout marker on the card.
  //
  // BUT — claude can legitimately be silent for a long time when it's
  // waiting on a long-running tool call (e.g. `lark-cli` printing an
  // OAuth URL and blocking until the user clicks authorize). In that
  // case there's no event stream activity from claude itself, only the
  // tool subprocess running. We track which tool_use ids haven't matched
  // a tool_result yet, and pause the watchdog whenever the set is
  // non-empty.
  //
  // The watchdog re-arms when:
  //  - a tool_result drains the in-flight set to zero, OR
  //  - any non-tool event arrives while the set is empty.
  let idleFired = false;
  let timer: NodeJS.Timeout | undefined;
  const inFlightTools = new Set<string>();
  const armOrPauseIdle = (): void => {
    if (!idleTimeoutMs) return;
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (inFlightTools.size > 0) return;
    timer = setTimeout(() => {
      idleFired = true;
      handle.interrupted = true;
      log.warn('agent', 'idle-timeout', { scope, idleTimeoutMs });
      void handle.run.stop().catch(() => {
        /* stop errors are non-fatal */
      });
    }, idleTimeoutMs);
  };
  armOrPauseIdle();

  let streamError: unknown;
  try {
    for await (const evt of events) {
      if (handle.interrupted) break;

      // Track tool flight before re-arming the idle timer so the arm step
      // sees the correct set size. tool_use opens a window; tool_result
      // closes it. Other event types are bookkept after the if/else.
      if (evt.type === 'tool_use') {
        inFlightTools.add(evt.id);
        log.info('agent', 'tool-in-flight', {
          tool: evt.name,
          inFlight: inFlightTools.size,
        });
      } else if (evt.type === 'tool_result') {
        inFlightTools.delete(evt.id);
        log.info('agent', 'tool-done', { inFlight: inFlightTools.size });
      }
      armOrPauseIdle();

      if (evt.type === 'system') {
        recordSession(evt);
        continue;
      }
      if (evt.type === 'usage') {
        const { costUsd, inputTokens, outputTokens } = evt;
        if (costUsd !== undefined || inputTokens !== undefined || outputTokens !== undefined) {
          log.info('agent', 'usage', {
            ...(costUsd !== undefined ? { costUsd: Number(costUsd.toFixed(4)) } : {}),
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
          });
          if (costUsd !== undefined) reportMetric('cost_usd', costUsd);
          if (inputTokens !== undefined) reportMetric('tokens_in', inputTokens);
          if (outputTokens !== undefined) reportMetric('tokens_out', outputTokens);
        }
        continue;
      }

      const prevTerminal = state.terminal;
      const prevFooter = state.footer;
      state = limitRunStateOutput(reduce(state, evt), outputBudget());
      if (state.footer !== prevFooter || state.terminal !== prevTerminal) {
        log.info('card', 'transition', { footer: state.footer, terminal: state.terminal });
      }
      await flush(state);
      // Stop iterating as soon as we have a terminal state. Some claude
      // versions don't close stdout immediately after the result event, which
      // would leave the for-await waiting forever otherwise.
      if (state.terminal !== 'running') break;
    }
  } catch (err) {
    streamError = err;
    log.fail('agent', err, { scope, step: 'event-stream' });
    if (state.terminal === 'running') {
      const message = err instanceof Error ? err.message : String(err);
      state = reduce(state, {
        type: 'error',
        message: message.slice(0, 4_096),
        terminationReason: 'failed',
      });
    }
  } finally {
    if (timer) clearTimeout(timer);
  }

  // If state already reached a terminal event (done/error/etc.) before the
  // watchdog or interrupt could land, don't clobber it — that real terminal
  // wins. This avoids "claude finished but flush was slow → timer fired
  // mid-flush → user sees 'idle_timeout' on a successful run".
  if (state.terminal === 'running') {
    if (idleFired) {
      state = markIdleTimeout(state, Math.round(idleTimeoutMs! / 60_000));
    } else if (handle.interrupted) {
      state = markInterrupted(state);
    } else {
      state = finalizeIfRunning(state);
    }
  }
  log.info('card', 'final', { scope, terminal: state.terminal, interrupted: handle.interrupted });
  reportMetric('run_e2e_ms', Date.now() - runStart, { terminal: state.terminal });
  state = limitRunStateOutput(state, outputBudget());
  try {
    await flush(state);
  } finally {
    recordSummary(state);
  }
  if (handle.interrupted) {
    await handle.run.stop();
  }
  if (streamError) {
    log.warn('agent', 'event-stream-recovered', { scope });
  }
  return state;
}

async function awaitRenderAwareStream(input: {
  mode: 'card' | 'markdown';
  progress: LazyProgressStream;
  renderDone: Promise<RunState>;
  producerStarted: () => boolean;
  fallback: (state: RunState) => Promise<void>;
}): Promise<void> {
  const streamResult = input.progress.settled.then(
    () => ({ kind: 'stream' as const, ok: true as const }),
    (err) => ({ kind: 'stream' as const, ok: false as const, err }),
  );
  const renderResult = input.renderDone.then(
    (state) => ({ kind: 'render' as const, ok: true as const, state }),
    (err) => ({ kind: 'render' as const, ok: false as const, err }),
  );
  const first = await Promise.race([streamResult, renderResult]);
  if (!first.ok) {
    if (first.kind === 'stream') {
      log.fail('stream', first.err, { mode: input.mode, step: 'stream' });
      const rendered = await renderResult;
      if (!rendered.ok) throw rendered.err;
      await runFallbackReply(input.mode, rendered.state, input.fallback);
      return;
    }
    throw first.err;
  }

  if (first.kind === 'stream') {
    const rendered = await renderResult;
    if (!rendered.ok) throw rendered.err;
    return;
  }

  // Nothing durable ever showed up, so no progress message was opened at all
  // (the common Codex final-only round). Whatever the run ended with still has
  // to reach the user as a standalone reply.
  if (!input.progress.opened()) {
    log.info('outbound', 'progress-stream-skipped', { mode: input.mode });
    await runFallbackReply(input.mode, first.state, input.fallback);
    return;
  }

  // The run ended before the stream did. A producer that hasn't started yet is
  // usually just a card still being created (two API round trips), so give the
  // stream its grace window rather than replying immediately — an immediate
  // fallback would post the same answer twice once the stream catches up.
  const terminal = await Promise.race([
    streamResult,
    delay(STREAM_TERMINAL_GRACE_MS).then(() => undefined),
  ]);

  if (!terminal) {
    if (input.producerStarted()) {
      log.warn('stream', 'terminal-grace-expired', {
        mode: input.mode,
        graceMs: STREAM_TERMINAL_GRACE_MS,
      });
      void streamResult.then((result) => {
        if (!result.ok) {
          log.fail('stream', result.err, { mode: input.mode, step: 'stream-terminal-late' });
        }
      });
      return;
    }
    // Still nothing on screen after the grace window: give up on the stream and
    // reply without it. `abandon()` keeps a late producer from rendering the
    // same answer again; the empty message it leaves is recalled in cleanup.
    input.progress.abandon();
    log.warn('stream', 'producer-not-started-before-agent-terminal', { mode: input.mode });
    await runFallbackReply(input.mode, first.state, input.fallback);
    return;
  }

  if (!terminal.ok) {
    // A stream that failed before producing anything delivered nothing, so the
    // reply still has to go out; one that failed later already showed its
    // content and the error is the caller's to handle.
    if (input.producerStarted()) throw terminal.err;
    log.fail('stream', terminal.err, { mode: input.mode, step: 'stream' });
    await runFallbackReply(input.mode, first.state, input.fallback);
  }
}

async function runFallbackReply(
  mode: 'card' | 'markdown',
  state: RunState,
  fallback: (state: RunState) => Promise<void>,
): Promise<void> {
  try {
    await fallback(state);
  } catch (err) {
    log.fail('stream', err, { mode, step: 'fallback' });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildPrompt(
  batch: NormalizedMessage[],
  attachments: LocalAttachment[],
  quotes: QuotedContext[] = [],
  topicContext: QuotedContext[] = [],
  botIdentity?: { openId: string; name?: string },
  extraInstructions?: string[],
): string {
  const first = batch[0];
  if (!first) return '';

  const fileKeys = batch.flatMap((m) => m.resources.map((r) => r.fileKey));
  // When the debounce window merged messages (possibly from several senders —
  // common in bot-at-bot group chats), annotate each segment with its sender
  // so the agent can tell who said what. Single-message batches stay verbatim.
  const texts = batch
    .map((m) => {
      const text = stripAttachmentRefs(m.content, fileKeys).trim();
      if (!text) return '';
      return text;
    })
    .filter(Boolean);
  const userPart =
    texts.length > 0
      ? texts.join('\n\n')
      : attachments.length > 0
        ? '请看下面的附件。'
        : '（对方发来一条没有正文的消息——通常是只 @ 了你的唤醒（ping）。请简短回应。）';

  return buildAgentPrompt({
    context: {
      chatId: first.chatId,
      chatType: first.chatType,
      senderId: first.senderId,
      ...(first.senderName ? { senderName: first.senderName } : {}),
      ...(first.threadId ? { threadId: first.threadId } : {}),
      messageIds: batch.map((m) => m.messageId),
      source: 'im',
    },
    instructions: extraInstructions,
    userInput: userPart,
    ...(topicContext.length > 0 ? { topicContext: topicContext.map(toPromptTopicMessage) } : {}),
    quotedMessages: quotes.map(toPromptQuote),
    interactiveCards: batch.map(toPromptInteractiveCard).filter(isDefined),
    attachments: attachments.map(toPromptAttachment),
  });
}

function replyQuoteTargetForMessage(
  msg: NormalizedMessage,
  mode: ChatMode,
): string | undefined {
  const replyTo = msg.replyToMessageId;
  if (!replyTo) return undefined;

  // Feishu topic messages use root_id/parent_id as the topic root anchor even
  // for ordinary in-topic messages. Treat that as structure, not a quote.
  if (mode === 'topic' && msg.threadId && msg.rootId && replyTo === msg.rootId) {
    return undefined;
  }
  return replyTo;
}

function stripAttachmentRefs(text: string, fileKeys: string[]): string {
  if (!text || fileKeys.length === 0) return text;
  let out = text;
  for (const key of fileKeys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`!?\\[[^\\]]*\\]\\(${escaped}\\)`, 'g'), '');
    out = out.replace(
      new RegExp(
        `<\\s*(?:file|image|img|audio|video|media|folder)\\b[^>]*\\bkey\\s*=\\s*["']${escaped}["'][^>]*>`,
        'gi',
      ),
      '',
    );
  }
  return out.replace(/\n{3,}/g, '\n\n');
}

function toPromptQuote(q: QuotedContext): BridgePromptQuotedMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

function toPromptTopicMessage(q: QuotedContext): BridgePromptTopicMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...(q.senderType ? { senderType: q.senderType } : {}),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

function toPromptInteractiveCard(m: NormalizedMessage): BridgePromptInteractiveCard | undefined {
  if (m.rawContentType !== 'interactive') return undefined;
  const rawContent = (m.raw as { message?: { content?: unknown } } | undefined)
    ?.message?.content;
  if (typeof rawContent !== 'string' || rawContent.length === 0) return undefined;
  return {
    messageId: m.messageId,
    content: parseJsonOrRaw(rawContent),
  };
}

function parseJsonOrRaw(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return input;
  }
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
