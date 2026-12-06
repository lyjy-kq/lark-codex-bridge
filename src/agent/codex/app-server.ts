/**
 * 本文件封装 Codex app-server 的 JSON-RPC 协议。
 *
 * 适配器通过本文件构造初始化、线程和回合请求，并将 app-server 的通知
 * 转换为桥接器统一的 AgentEvent。协议仍属于 Codex 的实验性接口，因此
 * 所有字段读取都使用运行时校验，避免单个版本的事件变化导致进程崩溃。
 */

import { log } from '../../core/logger';
import type { AgentEvent } from '../types';

/** 表示 JSON-RPC 请求可以使用的 ID 类型。 */
export type JsonRpcId = number | string;

/** 表示发往 app-server 的 JSON-RPC 请求。 */
export interface JsonRpcRequest {
  /** 用于匹配响应的请求 ID。 */
  id: JsonRpcId;
  /** 要调用的 app-server 方法名称。 */
  method: string;
  /** 方法参数对象。 */
  params: Record<string, unknown>;
}

/** 表示不需要响应的 JSON-RPC 通知。 */
export interface JsonRpcNotification {
  /** 通知方法名称。 */
  method: string;
  /** 通知参数对象。 */
  params?: Record<string, unknown>;
}

/** 表示 app-server 返回的 JSON-RPC 响应。 */
export interface JsonRpcResponse {
  /** 对应请求的 ID。 */
  id: JsonRpcId;
  /** 成功时返回的结果对象。 */
  result?: unknown;
  /** 失败时返回的错误对象。 */
  error?: {
    /** JSON-RPC 错误码。 */
    code?: number;
    /** 面向诊断的错误信息。 */
    message?: string;
    /** provider 或 Codex 额外返回的数据。 */
    data?: unknown;
  };
}

/** 表示一次 app-server 回合的工作目录和权限配置。 */
export interface CodexAppServerThreadOptions {
  /** Codex 线程使用的绝对工作目录。 */
  cwd: string;
  /** Codex 线程的沙箱级别。 */
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** 可选的模型 ID。 */
  model?: string;
  /** 注入到 Codex thread 的桥接器系统说明。 */
  systemPrompt?: string;
  /** 已存在的 Codex thread ID。 */
  threadId?: string;
  /** 新建 thread 时使用的原生来源，clear 用于标记清空会话。 */
  sessionStartSource?: 'startup' | 'clear';
}

/** 表示 app-server 回合结束时返回的状态。 */
export interface CodexAppServerTurnCompletion {
  /** app-server 返回的回合 ID。 */
  turnId?: string;
  /** app-server 返回的线程 ID。 */
  threadId?: string;
  /** 回合状态。 */
  status: 'completed' | 'interrupted' | 'failed' | 'inProgress' | string;
  /** Codex 返回的失败原因。 */
  errorMessage?: string;
}

/** 表示通知翻译结果以及可能的回合完成信号。 */
export interface CodexAppServerNotificationResult {
  /** 需要交给桥接器渲染的事件。 */
  events: AgentEvent[];
  /** 如果通知结束了回合，则包含结束详情。 */
  turnCompleted?: CodexAppServerTurnCompletion;
}

/** 表示 app-server 适配器能够产生的终止原因。 */
export type CodexFinishReason = 'failed' | 'interrupted' | 'timeout';

/** 返回 Codex app-server 的启动参数。 */
export function buildCodexAppServerArgs(): string[] {
  return [
    'app-server',
    '--listen',
    'stdio://',
  ];
}

/** 构造 app-server 初始化请求。 */
export function buildInitializeRequest(requestId: JsonRpcId): JsonRpcRequest {
  return {
    id: requestId,
    method: 'initialize',
    params: {
      clientInfo: {
        name: 'lark-channel-bridge',
        title: 'Lark Channel Bridge',
        version: '0.6.4-app-server',
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
      },
    },
  };
}

/** 构造初始化完成通知。 */
export function buildInitializedNotification(): JsonRpcNotification {
  return {
    method: 'initialized',
    params: {},
  };
}

/** 构造创建或恢复 Codex thread 的请求。 */
export function buildThreadRequest(
  requestId: JsonRpcId,
  options: CodexAppServerThreadOptions,
): JsonRpcRequest {
  const commonParams: Record<string, unknown> = {
    cwd: options.cwd,
    
    sandbox: options.sandbox,
    approvalPolicy: 'never',
  };

  if (options.model) {
    commonParams.model = options.model;
  }

  if (options.systemPrompt) {
    commonParams.baseInstructions = options.systemPrompt;
  }

  if (options.threadId) {
    return {
      id: requestId,
      method: 'thread/resume',
      params: {
        ...commonParams,
        threadId: options.threadId,
        excludeTurns: true,
      },
    };
  }

  return {
    id: requestId,
    method: 'thread/start',
    params: {
      ...commonParams,
      ephemeral: false,
      sessionStartSource: options.sessionStartSource ?? 'startup',
      threadSource: 'lark-channel-bridge',
    },
  };
}

/**
 * 构造启动 Codex 回合的请求。
 *
 * @param requestId JSON-RPC 请求 ID。
 * @param threadId 目标 Codex thread ID。
 * @param prompt 要发送给 Codex 的文本。
 * @param imagePaths 要附加到本回合的本地图片路径。
 * @param model 本回合及后续回合使用的模型覆盖。
 * @param reasoningEffort 本回合及后续回合使用的推理强度覆盖。
 * @returns 已填充 `turn/start` 参数的 JSON-RPC 请求。
 */
export function buildTurnStartRequest(
  requestId: JsonRpcId,
  threadId: string,
  prompt: string,
  imagePaths: readonly string[] = [],
  model?: string,
  reasoningEffort?: string,
): JsonRpcRequest {
  const input: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: prompt,
      text_elements: [],
    },
  ];

  for (const imagePath of imagePaths) {
    input.push({
      type: 'localImage',
      path: imagePath,
    });
  }

  return {
    id: requestId,
    method: 'turn/start',
    params: {
      threadId,
      input,
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { effort: reasoningEffort } : {}),
    },
  };
}

/**
 * 构造向正在执行的 Codex 回合追加用户输入的请求。
 *
 * `expectedTurnId` 是 app-server 的并发保护：只有当前活动 turn 与它
 * 一致时才会接收 steer，避免消息被注入到已经结束或替换掉的回合。
 */
export function buildTurnSteerRequest(
  requestId: JsonRpcId,
  threadId: string,
  expectedTurnId: string,
  prompt: string,
  imagePaths: readonly string[] = [],
): JsonRpcRequest {
  return {
    id: requestId,
    method: 'turn/steer',
    params: {
      threadId,
      expectedTurnId,
      input: [
        {
          type: 'text',
          text: prompt,
        },
        ...imagePaths.map((path) => ({
          type: 'localImage',
          path,
        })),
      ],
    },
  };
}

/** 构造中断正在运行回合的请求。 */
export function buildTurnInterruptRequest(
  requestId: JsonRpcId,
  threadId: string,
  turnId: string,
): JsonRpcRequest {
  return {
    id: requestId,
    method: 'turn/interrupt',
    params: {
      threadId,
      turnId,
    },
  };
}

/** 判断未知值是否为普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 从未知对象读取普通对象字段。 */
function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/** 从未知对象读取非空字符串字段。 */
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** 从未知对象读取数字字段。 */
function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/** 截断协议错误文本，避免异常响应撑爆飞书消息。 */
function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/** 从 JSON-RPC 错误响应中提取可读错误信息。 */
export function jsonRpcErrorMessage(response: JsonRpcResponse, fallback: string): string {
  const error = recordValue(response.error);
  return truncate(stringValue(error?.message) ?? fallback, 4096);
}

/**
 * 判断 app-server 是否报告了不可恢复的持久 thread。
 *
 * Codex 的不同版本会分别返回 `thread not found` 和
 * `no rollout found for thread id`；两者都表示桥接器保存的 thread
 * 不能再被恢复，调用方应创建新的 thread，而非继续重试原 ID。
 *
 * @param error app-server 请求抛出的未知异常。
 * @returns 当错误表示目标 thread 已不可恢复时返回 true。
 */
export function isMissingCodexThreadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:thread not found|no rollout found for thread id)/i.test(message);
}

/** 判断未知消息是否为 JSON-RPC 响应。 */
export function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  if (!isRecord(value) || !('id' in value)) {
    return false;
  }

  return 'result' in value || 'error' in value;
}

/** 判断未知消息是否为 app-server 发来的 JSON-RPC 请求。 */
export function isJsonRpcServerRequest(value: unknown): value is JsonRpcRequest {
  return isRecord(value) && 'id' in value && typeof value.method === 'string';
}

/** 构造拒绝或不支持的 server request 的 JSON-RPC 响应。 */
export function buildServerRequestResponse(request: JsonRpcRequest): JsonRpcResponse {
  if (
    request.method === 'item/commandExecution/requestApproval' ||
    request.method === 'item/fileChange/requestApproval' ||
    request.method === 'applyPatchApproval' ||
    request.method === 'execCommandApproval'
  ) {
    return {
      id: request.id,
      result: {
        decision: 'decline',
      },
    };
  }

  if (request.method === 'item/permissions/requestApproval') {
    return {
      id: request.id,
      result: {
        permissions: {},
        scope: 'turn',
        strictAutoReview: false,
      },
    };
  }

  if (request.method === 'item/tool/requestUserInput') {
    return {
      id: request.id,
      result: {
        answers: {},
      },
    };
  }

  if (request.method === 'mcpServer/elicitation/request') {
    return {
      id: request.id,
      result: {
        action: 'decline',
      },
    };
  }

  return {
    id: request.id,
    error: {
      code: -32601,
      message: `bridge does not support app-server request: ${request.method}`,
    },
  };
}

/** 负责把 app-server 通知转换为桥接器事件。 */
export class CodexAppServerTranslator {
  /** 当前 Codex thread ID。 */
  private threadId: string | undefined;

  /** 当前 Codex turn ID。 */
  private turnId: string | undefined;

  /** 是否已经生成终止事件。 */
  private terminal = false;

  /** 最近一次非终止协议错误。 */
  private lastNonTerminalError: string | undefined;

  /** 按 agent message item ID 保存增量文本。 */
  private readonly messageDeltas = new Map<string, string>();

  /** 按命令 item ID 保存流式命令输出。 */
  private readonly commandOutputDeltas = new Map<string, string>();

  /** 保存已经完成的 agent message 全文。 */
  private readonly completedMessages: string[] = [];

  /** 保存已开始的命令 item，便于校验完成事件。 */
  private readonly startedItems = new Set<string>();

  /** 保存协议漂移计数，供日志和测试诊断。 */
  private readonly drift = { unknownEvents: 0, anomalies: 0 };

  /** 设置线程 ID，并在首次确认线程时生成系统事件。 */
  public setThreadId(threadId: string): AgentEvent[] {
    if (this.threadId === threadId) {
      return [];
    }

    this.threadId = threadId;
    return [{ type: 'system', threadId }];
  }

  /** 设置回合 ID，供完成事件进行一致性校验。 */
  public setTurnId(turnId: string): void {
    this.turnId = turnId;
  }

  /** 读取当前线程 ID。 */
  public getThreadId(): string | undefined {
    return this.threadId;
  }

  /** 读取当前回合 ID。 */
  public getTurnId(): string | undefined {
    return this.turnId;
  }

  /** 判断是否已经产生终止事件。 */
  public terminalEmitted(): boolean {
    return this.terminal;
  }

  /** 返回协议漂移计数的快照。 */
  public protocolDrift(): { unknownEvents: number; anomalies: number } {
    return { ...this.drift };
  }

  /** 翻译一个 app-server 通知，并识别 turn/completed。 */
  public translateNotification(raw: unknown): CodexAppServerNotificationResult {
    if (!isRecord(raw) || typeof raw.method !== 'string') {
      this.drift.anomalies++;
      return { events: [] };
    }

    const params = recordValue(raw.params) ?? {};

    switch (raw.method) {
      case 'thread/started':
        return { events: this.translateThreadStarted(params) };
      case 'item/started':
        return { events: this.translateItemStarted(params) };
      case 'item/agentMessage/delta':
        return { events: this.translateAgentMessageDelta(params) };
      case 'item/completed':
        return { events: this.translateItemCompleted(params) };
      case 'turn/completed':
        return { events: [], turnCompleted: this.translateTurnCompleted(params) };
      case 'error':
        this.rememberNonTerminalError(params);
        return { events: [] };
      case 'remoteControl/status/changed':
      case 'thread/status/changed':
      case 'thread/goal/updated':
      case 'thread/goal/cleared':
      case 'thread/settings/updated':
        return { events: [] };
      case 'turn/started':
        return { events: this.translateTurnStarted(params) };
      case 'turn/plan/updated':
      case 'item/plan/delta':
      case 'item/fileChange/outputDelta':
      case 'item/fileChange/patchUpdated':
      case 'warning':
        return { events: [] };
      case 'item/commandExecution/outputDelta':
        this.translateCommandOutputDelta(params);
        return { events: [] };
      default:
        this.drift.unknownEvents++;
        log.warn('app-server', 'unknown_event', { eventType: raw.method });
        return { events: [] };
    }
  }

  /** 将线程创建通知转换为系统事件。 */
  private translateThreadStarted(params: Record<string, unknown>): AgentEvent[] {
    const thread = recordValue(params.thread);
    const threadId = stringValue(thread?.id ?? params.threadId);

    if (!threadId) {
      this.drift.anomalies++;
      return [];
    }

    return this.setThreadId(threadId);
  }

  /** 记录回合开始通知中的线程和回合 ID。 */
  private translateTurnStarted(params: Record<string, unknown>): AgentEvent[] {
    const threadId = stringValue(params.threadId);
    const turn = recordValue(params.turn);
    const turnId = stringValue(turn?.id ?? params.turnId);
    const events: AgentEvent[] = [];

    if (threadId) {
      events.push(...this.setThreadId(threadId));
    }
    if (turnId) {
      this.setTurnId(turnId);
    }
    if (!threadId && !turnId) {
      this.drift.anomalies++;
    }
    return events;
  }

  /** 将命令开始通知转换为工具调用事件。 */
  private translateItemStarted(params: Record<string, unknown>): AgentEvent[] {
    const item = recordValue(params.item);
    const itemType = stringValue(item?.type);

    if (!item || (itemType !== 'commandExecution' && itemType !== 'command_execution')) {
      return [];
    }

    const itemId = stringValue(item.id);
    if (!itemId) {
      this.drift.anomalies++;
      return [];
    }

    this.startedItems.add(itemId);
    return [
      {
        type: 'tool_use',
        id: itemId,
        name: 'command_execution',
        input: {
          command: stringValue(item.command) ?? '',
        },
      },
    ];
  }

  /** 将 agent message 增量转换为流式文本事件。 */
  private translateAgentMessageDelta(params: Record<string, unknown>): AgentEvent[] {
    const itemId = stringValue(params.itemId);
    const delta = stringValue(params.delta);

    if (!itemId || !delta) {
      this.drift.anomalies++;
      return [];
    }

    this.messageDeltas.set(itemId, `${this.messageDeltas.get(itemId) ?? ''}${delta}`);
    return [{ type: 'text', delta }];
  }

  /** 累积命令输出增量，等待 item 完成时一次性发送工具结果。 */
  private translateCommandOutputDelta(params: Record<string, unknown>): void {
    const itemId = stringValue(params.itemId);
    const delta = stringValue(params.delta);
    if (!itemId || !delta) {
      this.drift.anomalies++;
      return;
    }
    this.commandOutputDeltas.set(itemId, `${this.commandOutputDeltas.get(itemId) ?? ''}${delta}`);
  }

  /** 将 item 完成通知转换为最终消息或工具结果。 */
  private translateItemCompleted(params: Record<string, unknown>): AgentEvent[] {
    const item = recordValue(params.item);
    const itemType = stringValue(item?.type);

    if (!item) {
      this.drift.anomalies++;
      return [];
    }

    if (itemType === 'agentMessage' || itemType === 'agent_message') {
      const itemId = stringValue(item.id);
      const message = stringValue(item.text ?? item.message) ?? (itemId ? this.messageDeltas.get(itemId) : undefined);
      if (message) {
        this.completedMessages.push(message);
      }
      return [];
    }

    if (itemType !== 'commandExecution' && itemType !== 'command_execution') {
      return [];
    }

    const itemId = stringValue(item.id);
    if (!itemId) {
      this.drift.anomalies++;
      return [];
    }

    if (!this.startedItems.has(itemId)) {
      this.drift.anomalies++;
    }
    this.startedItems.delete(itemId);

    const exitCode = numberValue(item.exitCode ?? item.exit_code);
    const status = stringValue(item.status);
    const output =
      stringValue(item.aggregatedOutput ?? item.aggregated_output ?? item.output ?? item.stdout) ??
      this.commandOutputDeltas.get(itemId) ??
      '';
    this.commandOutputDeltas.delete(itemId);
    return [
      {
        type: 'tool_result',
        id: itemId,
        output,
        isError: status === 'failed' || status === 'declined' || (exitCode !== undefined && exitCode !== 0),
      },
    ];
  }

  /** 解析 turn/completed 通知中的线程、回合和错误字段。 */
  private translateTurnCompleted(params: Record<string, unknown>): CodexAppServerTurnCompletion {
    const turn = recordValue(params.turn);
    const error = recordValue(turn?.error);
    const turnId = stringValue(turn?.id ?? params.turnId) ?? this.turnId;
    const threadId = stringValue(params.threadId) ?? this.threadId;
    const status = stringValue(turn?.status) ?? 'failed';
    const errorMessage = stringValue(error?.message ?? turn?.error);

    if (turnId) {
      this.turnId = turnId;
    }
    if (threadId) {
      this.threadId = threadId;
    }

    return {
      ...(turnId ? { turnId } : {}),
      ...(threadId ? { threadId } : {}),
      status,
      ...(errorMessage ? { errorMessage } : {}),
    };
  }

  /** 记录非终止协议错误，并写入诊断日志。 */
  private rememberNonTerminalError(params: Record<string, unknown>): void {
    const nestedError = recordValue(params.error);
    const message = stringValue(params.message ?? nestedError?.message ?? params.error);
    if (!message) {
      return;
    }

    this.lastNonTerminalError = message;
    log.warn('app-server', 'error_event', { message: truncate(message, 500) });
  }

  /** 处理正常、失败和中断的回合结束状态。 */
  public completeTurn(
    completion: CodexAppServerTurnCompletion,
    forcedReason?: CodexFinishReason,
  ): AgentEvent[] {
    if (this.terminal) {
      return [];
    }

    this.terminal = true;
    const reason = forcedReason ?? completion.status;

    if (reason === 'interrupted') {
      return [{ type: 'done', threadId: this.threadId, terminationReason: 'interrupted' }];
    }

    if (reason === 'timeout') {
      return [
        {
          type: 'error',
          message: 'codex app-server turn timed out',
          terminationReason: 'timeout',
        },
      ];
    }

    if (reason !== 'completed') {
      return [
        {
          type: 'error',
          message: truncate(completion.errorMessage ?? this.lastNonTerminalError ?? 'codex turn failed', 4096),
          terminationReason: 'failed',
        },
      ];
    }

    const finalMessage = this.completedMessages.at(-1) ?? [...this.messageDeltas.values()].join('');
    const events: AgentEvent[] = finalMessage
      ? [{ type: 'final_text', content: finalMessage }]
      : [];
    events.push({ type: 'done', threadId: this.threadId, terminationReason: 'normal' });
    return events;
  }

  /** 在进程提前结束时生成统一失败或中断事件。 */
  public finish(reason: CodexFinishReason = 'failed'): AgentEvent[] {
    if (this.terminal) {
      return [];
    }

    this.terminal = true;
    if (reason === 'interrupted') {
      return [{ type: 'done', threadId: this.threadId, terminationReason: reason }];
    }

    return [
      {
        type: 'error',
        message: truncate(
          reason === 'timeout'
            ? 'codex app-server turn timed out'
            : `codex app-server stream ended before a terminal event${this.lastNonTerminalError ? `: ${this.lastNonTerminalError}` : ''}`,
          4096,
        ),
        terminationReason: reason === 'timeout' ? 'timeout' : 'failed',
      },
    ];
  }

  /** 将协议或启动错误转换为失败事件。 */
  public fail(message: string): AgentEvent[] {
    if (this.terminal) {
      return [];
    }

    this.terminal = true;
    return [
      {
        type: 'error',
        message: truncate(message, 4096),
        terminationReason: 'failed',
      },
    ];
  }
}
