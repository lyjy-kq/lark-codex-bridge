/**
 * 本文件实现 Codex app-server 运行适配器。
 *
 * 适配器将桥接器的 AgentAdapter 生命周期映射到 Codex app-server 的
 * JSON-RPC over stdio 协议：启动服务、初始化连接、创建或恢复 thread、
 * 启动 turn、翻译事件，并在回合结束或用户中断后安全回收子进程。
 * 每次运行使用独立的 app-server 连接，但 threadId 由 Codex 原生持久化，
 * 因此跨回合的上下文恢复仍然由 Codex 负责。
 */

import { createInterface, type Interface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { join } from 'node:path';
import type { SandboxMode } from '../../config/profile-schema';
import { log } from '../../core/logger';
import { mergeProcessEnv, spawnProcess, type SpawnedProcessByStdio } from '../../platform/spawn';
import { terminateProcessTree } from '../../platform/process-tree';
import { SpawnFailed } from '../../runtime/errors';
import { buildBridgeSystemPrompt } from '../bridge-system-prompt';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import type {
  NativeCommandClient,
  NativeCommandClientOptions,
} from '../native-commands';
import { checkAgentAvailability, type AgentAvailability } from '../preflight';
import type {
  AgentAdapter,
  AgentBotIdentity,
  AgentEvent,
  AgentRun,
  AgentRunOptions,
} from '../types';
import {
  buildCodexAppServerArgs,
  buildInitializedNotification,
  buildInitializeRequest,
  buildServerRequestResponse,
  buildThreadRequest,
  buildTurnInterruptRequest,
  buildTurnSteerRequest,
  buildTurnStartRequest,
  isMissingCodexThreadError,
  isJsonRpcResponse,
  isJsonRpcServerRequest,
  jsonRpcErrorMessage,
  CodexAppServerTranslator,
  type CodexFinishReason,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './app-server';

/** 描述 Codex app-server 适配器的构造参数。 */
export interface CodexAppServerAdapterOptions {
  /** Codex CLI 可执行文件路径。 */
  binary: string;
  /** 当前桥接器 profile 的状态目录。 */
  profileStateDir: string;
  /** 显式指定的 Codex home 目录。 */
  codexHome?: string;
  /** 是否继承当前用户的 CODEX_HOME。 */
  inheritCodexHome?: boolean;
  /** 保留旧配置字段以兼容 profile schema。 */
  ignoreUserConfig?: boolean;
  /** 保留旧配置字段以兼容 profile schema。 */
  ignoreRules?: boolean;
  /** 默认沙箱级别。 */
  sandbox?: SandboxMode;
  /** 停止进程时等待优雅退出的毫秒数。 */
  stopGraceMs?: number;
  /** 注入到 Codex 子进程的桥接器 profile 环境。 */
  larkChannel?: LarkChannelEnvContext;
  /** JSON-RPC 请求的响应超时时间。 */
  requestTimeoutMs?: number;
}

/** 表示 app-server 子进程的标准 IO 类型。 */
type CodexAppServerChild = SpawnedProcessByStdio<Writable, Readable, Readable>;

/** 表示异步队列中等待返回的读取请求。 */
interface QueueWaiter<T> {
  /** 交付队列值或结束状态的回调。 */
  resolve: (result: IteratorResult<T>) => void;
  /** 队列异常时拒绝读取 promise。 */
  reject: (error: unknown) => void;
}

/** 表示尚未完成的 JSON-RPC 请求。 */
interface PendingRequest {
  /** 请求超时定时器。 */
  timer: ReturnType<typeof setTimeout>;
  /** 请求成功时交付结果。 */
  resolve: (result: unknown) => void;
  /** 请求失败时交付错误。 */
  reject: (error: unknown) => void;
}

/** 表示连接级别的异步通知队列。 */
class AsyncValueQueue<T> {
  /** 已经到达但尚未被读取的值。 */
  private readonly values: T[] = [];

  /** 正在等待下一个值的读取者。 */
  private readonly waiters: QueueWaiter<T>[] = [];

  /** 队列是否已经结束。 */
  private ended = false;

  /** 队列结束时携带的异常。 */
  private terminalError: unknown;

  /** 向队列追加一个值，优先唤醒最早的读取者。 */
  public push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value });
      return;
    }
    if (!this.ended) this.values.push(value);
  }

  /** 结束队列，并唤醒所有等待读取者。 */
  public end(error?: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.terminalError = error;
    for (const waiter of this.waiters.splice(0)) {
      if (error) {
        waiter.reject(error);
      } else {
        waiter.resolve({ done: true, value: undefined as never });
      }
    }
  }

  /** 读取下一个值，队列结束后返回迭代结束标记。 */
  public next(): Promise<IteratorResult<T>> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve({ done: false, value });
    if (this.ended) {
      if (this.terminalError) return Promise.reject(this.terminalError);
      return Promise.resolve({ done: true, value: undefined as never });
    }
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

/** 描述可供命令客户端复用的 app-server RPC 连接。 */
export interface CodexAppServerRpcConnection {
  /** 发送一个 JSON-RPC 请求并等待结果。 */
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** 发送一个 JSON-RPC 通知。 */
  notify(method: string, params?: Record<string, unknown>): void;
}

/** 描述一次短生命周期 app-server RPC 连接的启动参数。 */
export interface CodexAppServerRpcOptions {
  /** Codex CLI 可执行文件路径。 */
  binary: string;
  /** 子进程工作目录。 */
  cwd?: string;
  /** 当前 profile 的状态目录。 */
  profileStateDir: string;
  /** 显式指定的 Codex home。 */
  codexHome?: string;
  /** 是否继承当前用户的 Codex home。 */
  inheritCodexHome?: boolean;
  /** 注入到子进程的桥接器环境。 */
  larkChannel?: LarkChannelEnvContext;
  /** 单次 RPC 请求超时时间。 */
  requestTimeoutMs?: number;
  /** 回调结束后等待优雅退出的时间。 */
  closeGraceMs?: number;
}

/** 封装一个 Codex app-server 子进程及其 JSON-RPC 通信。 */
class CodexAppServerConnection implements CodexAppServerRpcConnection {
  /** 被管理的 app-server 子进程。 */
  private readonly child: CodexAppServerChild;

  /** 标准输出的按行解析器。 */
  private readonly readline: Interface;

  /** 尚未完成的 JSON-RPC 请求表。 */
  private readonly pending = new Map<string, PendingRequest>();

  /** 服务端通知队列。 */
  private readonly notifications = new AsyncValueQueue<unknown>();

  /** 记录标准错误，便于进程失败时诊断。 */
  private readonly stderrChunks: Buffer[] = [];

  /** 下一个 JSON-RPC 请求 ID。 */
  private nextRequestId = 1;

  /** 最近一次运行时错误。 */
  private runtimeError: Error | undefined;

  /** 是否已经开始关闭连接。 */
  private closing = false;

  /** 关闭操作的共享 promise，避免重复发送终止信号。 */
  private closePromise: Promise<void> | undefined;

  /** 创建连接并安装 stdout、stderr、退出事件处理器。 */
  public constructor(
    child: CodexAppServerChild,
    private readonly requestTimeoutMs: number,
  ) {
    this.child = child;
    this.readline = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.readline.on('line', (line) => this.handleLine(line));
    child.stderr.on('data', (chunk: Buffer) => this.handleStderr(chunk));
    child.once('error', (error) => this.handleProcessError(error));
    child.once('exit', (code, signal) => this.handleProcessExit(code, signal));
  }

  /** 发送请求并等待对应 JSON-RPC 响应。 */
  public request(
    method: JsonRpcRequest['method'],
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const id = this.nextRequestId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`codex app-server request timed out: ${method}`));
      }, this.requestTimeoutMs);
      this.pending.set(String(id), { timer, resolve, reject });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(String(id));
        reject(error);
      }
    });
  }

  /** 发送不需要响应的 JSON-RPC 通知。 */
  public notify(method: string, params?: Record<string, unknown>): void {
    this.write({ method, ...(params ? { params } : {}) });
  }

  /** 读取下一个服务端通知。 */
  public nextNotification(): Promise<IteratorResult<unknown>> {
    return this.notifications.next();
  }

  /** 返回当前连接是否已经关闭。 */
  public isClosed(): boolean {
    return this.isExited() || this.closing;
  }

  /** 返回当前子进程的诊断错误和标准错误文本。 */
  public diagnosticError(): Error | undefined {
    if (this.runtimeError) return this.runtimeError;
    const stderr = Buffer.concat(this.stderrChunks).toString('utf8').trim();
    return stderr ? new Error(stderr.slice(0, 1000)) : undefined;
  }

  /** 等待进程退出，超时后返回 false。 */
  public waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.isExited()) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const onExit = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.child.removeListener('exit', onExit);
        resolve(false);
      }, timeoutMs);
      this.child.once('exit', onExit);
    });
  }

  /** 发送中断请求并在宽限期后终止 app-server 进程。 */
  public async interrupt(
    threadId: string | undefined,
    turnId: string | undefined,
    graceMs: number,
  ): Promise<void> {
    if (threadId && turnId && !this.isClosed()) {
      const request = buildTurnInterruptRequest(0, threadId, turnId);
      await Promise.race([
        this.request(request.method, request.params).catch(() => undefined),
        delay(500),
      ]);
    }
    await this.close(graceMs);
  }

  /** 关闭连接并确保不会留下孤儿 app-server 进程。 */
  public async close(graceMs: number): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = this.closeProcessGracefully(graceMs);
    return this.closePromise;
  }

  /**
   * 先关闭标准输入，让 app-server 写完 thread 状态后自行退出。
   *
   * Windows 的 `taskkill /F` 会直接终止 Codex，若在回合结束后立刻使用，
   * SQLite 索引可能尚未提交，导致下次 `thread/resume` 报 thread not found。
   * 仅当标准输入关闭后的宽限期耗尽时，才递归强制清理进程树。
   *
   * @param graceMs 等待 app-server 自行退出的最长时间。
   * @returns 子进程已退出或已被强制回收后的 Promise。
   */
  private async closeProcessGracefully(graceMs: number): Promise<void> {
    if (this.isExited()) return;
    try {
      this.child.stdin.end();
    } catch (error) {
      log.warn('agent', 'app-server-stdin-close-failed', {
        pid: this.child.pid ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (await this.waitForExit(graceMs)) return;

    log.info('agent', 'app-server-stop-tree', {
      pid: this.child.pid ?? null,
      graceMs: 0,
    });
    await terminateProcessTree(this.child, { graceMs: 0 }).catch((error) => {
      log.warn('agent', 'app-server-stop-tree-failed', {
        pid: this.child.pid ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /** 判断子进程是否已退出。 */
  private isExited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  /** 写入一行 JSON-RPC 消息。 */
  private write(message: Record<string, unknown>): void {
    if (this.isClosed()) throw new Error('codex app-server connection is closed');
    this.child.stdin.write(`${JSON.stringify(message)}\n`, 'utf8');
  }

  /** 解析一行 stdout，并将响应、请求和通知分发到对应队列。 */
  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      log.warn('agent', 'app-server-invalid-json', { line: trimmed.slice(0, 500) });
      return;
    }

    if (isJsonRpcResponse(parsed)) {
      this.resolveResponse(parsed);
      return;
    }
    if (isJsonRpcServerRequest(parsed)) {
      this.respondToServerRequest(parsed);
      return;
    }
    this.notifications.push(parsed);
  }

  /** 处理 JSON-RPC 响应并完成对应的 pending 请求。 */
  private resolveResponse(response: JsonRpcResponse): void {
    const pending = this.pending.get(String(response.id));
    if (!pending) {
      log.warn('agent', 'app-server-unmatched-response', { id: response.id });
      return;
    }
    this.pending.delete(String(response.id));
    clearTimeout(pending.timer);
    if (response.error) {
      pending.reject(new Error(jsonRpcErrorMessage(response, 'codex app-server request failed')));
    } else {
      pending.resolve(response.result);
    }
  }

  /** 拒绝或安全处理 app-server 发来的服务端请求。 */
  private respondToServerRequest(request: JsonRpcRequest): void {
    try {
      this.write(buildServerRequestResponse(request) as unknown as Record<string, unknown>);
    } catch (error) {
      this.handleProcessError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** 记录标准错误输出并保留逐行诊断日志。 */
  private handleStderr(chunk: Buffer): void {
    this.stderrChunks.push(chunk);
    const text = chunk.toString('utf8').trim();
    if (text) log.warn('agent', 'app-server-stderr', { line: text.slice(0, 1000) });
  }

  /** 记录子进程级别的错误并结束通知队列。 */
  private handleProcessError(error: Error): void {
    this.runtimeError = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.notifications.end(error);
  }

  /** 记录子进程退出并唤醒所有等待者。 */
  private handleProcessExit(code: number | null, signal: NodeJS.Signals | null): void {
    log.info('agent', 'app-server-exit', {
      pid: this.child.pid ?? null,
      code,
      signal,
    });
    const stderr = Buffer.concat(this.stderrChunks).toString('utf8').trim();
    const error = this.closing
      ? undefined
      : this.runtimeError ??
        (code !== 0 || stderr
          ? new Error(
              `codex app-server exited with code ${code ?? 'unknown'}${stderr ? `: ${stderr.slice(0, 1000)}` : ''}`,
            )
          : undefined);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error ?? new Error('codex app-server exited before response'));
    }
    this.pending.clear();
    this.readline.close();
    this.notifications.end(error);
  }
}

/**
 * 启动一个 app-server 连接并在回调结束后可靠关闭它。
 * 命令层使用该工厂执行 model、goal 和 thread 管理请求，避免重复实现
 * JSON-RPC 响应匹配、服务端请求拒绝和进程回收逻辑。
 */
export async function withCodexAppServerRpc<T>(
  options: CodexAppServerRpcOptions,
  callback: (connection: CodexAppServerRpcConnection) => Promise<T>,
): Promise<T> {
  const envOverrides: NodeJS.ProcessEnv = buildLarkChannelEnv(options.larkChannel);
  if (options.codexHome) {
    envOverrides.CODEX_HOME = options.codexHome;
  } else if (options.inheritCodexHome === false) {
    envOverrides.CODEX_HOME = join(options.profileStateDir, 'codex-home');
  }
  const child = spawnProcess(options.binary, buildCodexAppServerArgs(), {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: mergeProcessEnv(process.env, envOverrides),
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as CodexAppServerChild;
  const connection = new CodexAppServerConnection(
    child,
    options.requestTimeoutMs ?? 15_000,
  );
  try {
    return await callback(connection);
  } finally {
    await connection.close(options.closeGraceMs ?? 2_000);
  }
}

/** 实现桥接器所需的 Codex app-server AgentAdapter。 */
export class CodexAppServerAdapter implements AgentAdapter {
  /** 桥接器内部的 agent 标识。 */
  public readonly id = 'codex';

  /** 展示给日志和状态卡片的 agent 名称。 */
  public readonly displayName = 'Codex CLI';

  /** Codex 可执行文件路径。 */
  private readonly binary: string;

  /** 当前 profile 的状态目录。 */
  private readonly profileStateDir: string;

  /** 可选的 Codex home 覆盖。 */
  private readonly codexHome: string | undefined;

  /** 是否继承当前用户的 Codex home。 */
  private readonly inheritCodexHome: boolean;

  /** 兼容 profile schema 的旧配置字段。 */
  private readonly ignoreUserConfig: boolean;

  /** 兼容 profile schema 的旧配置字段。 */
  private readonly ignoreRules: boolean;

  /** 默认沙箱级别。 */
  private readonly sandbox: SandboxMode;

  /** 默认停止宽限时间。 */
  private readonly defaultStopGraceMs: number;

  /** JSON-RPC 请求超时时间。 */
  private readonly requestTimeoutMs: number;

  /** 传递给 app-server 子进程的桥接器环境。 */
  private readonly larkChannel: LarkChannelEnvContext | undefined;

  /** 当前飞书机器人身份，用于构造桥接器系统提示。 */
  private botIdentity: AgentBotIdentity | undefined;

  /** 创建 app-server 适配器并保存 profile 级配置。 */
  public constructor(opts: CodexAppServerAdapterOptions) {
    this.binary = opts.binary;
    this.profileStateDir = opts.profileStateDir;
    this.codexHome = opts.codexHome;
    this.inheritCodexHome = opts.inheritCodexHome !== false;
    this.ignoreUserConfig = opts.ignoreUserConfig === true;
    this.ignoreRules = opts.ignoreRules !== false;
    this.sandbox = opts.sandbox ?? 'danger-full-access';
    this.defaultStopGraceMs = opts.stopGraceMs ?? 5000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 15_000;
    this.larkChannel = opts.larkChannel;
  }

  /** 设置当前飞书机器人身份。 */
  public setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
  }

  /** 检查 Codex 可执行文件是否存在。 */
  public async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  /** 返回 Codex 预检结果，供启动流程展示明确诊断。 */
  public async checkAvailability(): Promise<AgentAvailability> {
    return checkAgentAvailability({
      agentId: 'codex',
      agentName: 'Codex CLI',
      command: this.binary,
      binaryPath: this.binary,
    });
  }

  /** 在启动单次运行前确认 Codex 可执行文件可用。 */
  public async prepareRun(): Promise<void> {
    const availability = await this.checkAvailability();
    if (!availability.ok) {
      throw new SpawnFailed(
        'codex app-server binary check failed',
        availability.error,
        availability.diagnostic.code,
        availability.diagnostic,
      );
    }
  }

  /** 创建由命令层使用的 Codex app-server 原生命令客户端。 */
  public async createNativeCommandClient(
    options: NativeCommandClientOptions,
  ): Promise<NativeCommandClient> {
    const { CodexAppServerCommandClient } = await import('./command-client');
    return new CodexAppServerCommandClient({
      binary: this.binary,
      cwd: options.cwd,
      profileStateDir: this.profileStateDir,
      sandbox: options.sandbox,
      ...(this.codexHome ? { codexHome: this.codexHome } : {}),
      inheritCodexHome: this.inheritCodexHome,
      ...(this.larkChannel ? { larkChannel: this.larkChannel } : {}),
      systemPrompt: buildBridgeSystemPrompt(this.botIdentity),
      requestTimeoutMs: this.requestTimeoutMs,
    });
  }

  /** 启动一次 app-server 连接并返回统一 AgentRun。 */
  public run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd) throw new Error('cwd is required for CodexAppServerAdapter.run');

    const sandbox = opts.sandbox ?? this.sandbox;
    const envOverrides: NodeJS.ProcessEnv = buildLarkChannelEnv(this.larkChannel);
    if (this.codexHome) {
      envOverrides.CODEX_HOME = this.codexHome;
    } else if (!this.inheritCodexHome) {
      envOverrides.CODEX_HOME = join(this.profileStateDir, 'codex-home');
    }

    const args = buildCodexAppServerArgs();
    const child = spawnProcess(this.binary, args, {
      cwd: opts.cwd,
      env: mergeProcessEnv(process.env, envOverrides),
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as CodexAppServerChild;
    const connection = new CodexAppServerConnection(child, this.requestTimeoutMs);
    let stopReason: CodexFinishReason | undefined;
    let threadId: string | undefined = opts.threadId;
    let turnId: string | undefined;

    log.info('agent', 'app-server-spawn', {
      pid: child.pid ?? null,
      cwd: opts.cwd,
      hasThread: Boolean(opts.threadId),
      promptChars: opts.prompt.length,
      images: opts.images?.length ?? 0,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
      ignoreUserConfig: this.ignoreUserConfig,
      ignoreRules: this.ignoreRules,
    });

    return {
      runId: opts.runId,
      events: createAppServerEventStream(
        connection,
        opts,
        sandbox,
        this.botIdentity,
        () => stopReason,
        (value) => {
          threadId = value;
        },
        (value) => {
          turnId = value;
        },
        this.defaultStopGraceMs,
      ),
      steer: async (input) => {
        if (!threadId) throw new Error('codex thread is not ready for steering');
        if (!turnId) throw new Error('codex turn is not ready for steering');
        if (connection.isClosed()) throw new Error('codex app-server connection is closed');
        const request = buildTurnSteerRequest(
          0,
          threadId,
          turnId,
          input.prompt,
          input.images ?? [],
        );
        await connection.request(request.method, request.params);
      },
      stop: async () => {
        if (connection.isClosed()) return;
        stopReason = 'interrupted';
        await connection.interrupt(threadId, turnId, opts.stopGraceMs ?? this.defaultStopGraceMs);
      },
      waitForExit: (timeoutMs: number) => connection.waitForExit(timeoutMs),
    };
  }
}

/** 驱动初始化、thread、turn 和通知翻译，产生统一 AgentEvent 流。 */
async function* createAppServerEventStream(
  connection: CodexAppServerConnection,
  opts: AgentRunOptions,
  sandbox: SandboxMode,
  botIdentity: AgentBotIdentity | undefined,
  getStopReason: () => CodexFinishReason | undefined,
  setThreadId: (threadId: string) => void,
  setTurnId: (turnId: string) => void,
  stopGraceMs: number,
): AsyncGenerator<AgentEvent> {
  const translator = new CodexAppServerTranslator();
  try {
    const initialize = await connection.request(
      buildInitializeRequest(0).method,
      buildInitializeRequest(0).params,
    );
    if (!initialize || typeof initialize !== 'object') {
      throw new Error('codex app-server returned malformed initialize response');
    }
    connection.notify(
      buildInitializedNotification().method,
      buildInitializedNotification().params,
    );

    const threadOptions = {
      cwd: opts.cwd!,
      sandbox,
      ...(opts.model ? { model: opts.model } : {}),
      systemPrompt: buildBridgeSystemPrompt(botIdentity),
      ...(opts.threadStartSource ? { sessionStartSource: opts.threadStartSource } : {}),
      ...(opts.threadId ? { threadId: opts.threadId } : {}),
    };

    // 若历史 thread 已丢失，则丢弃不可恢复的 ID，并在同一连接中创建
    // 真正可运行的新 thread。
    let threadRequest = buildThreadRequest(0, threadOptions);
    let threadResult: unknown;
    try {
      threadResult = await connection.request(threadRequest.method, threadRequest.params);
    } catch (error) {
      if (!opts.threadId || !isMissingCodexThreadError(error)) throw error;
      log.warn('agent', 'app-server-thread-resume-missing-thread', {
        hasThreadId: true,
      });
      threadRequest = buildThreadRequest(0, {
        ...threadOptions,
        threadId: undefined,
        sessionStartSource: opts.threadStartSource ?? 'startup',
      });
      threadResult = await connection.request(threadRequest.method, threadRequest.params);
    }
    const resolvedThreadId = extractThreadId(threadResult) ?? opts.threadId;
    if (!resolvedThreadId) throw new Error('codex app-server response did not include thread id');
    setThreadId(resolvedThreadId);
    yield* translator.setThreadId(resolvedThreadId);

    const turnRequest = buildTurnStartRequest(
      0,
      resolvedThreadId,
      opts.prompt,
      opts.images ?? [],
      opts.model,
      opts.reasoningEffort,
    );
    const turnResult = await connection.request(turnRequest.method, turnRequest.params);
    const resolvedTurnId = extractTurnId(turnResult);
    if (resolvedTurnId) {
      setTurnId(resolvedTurnId);
      translator.setTurnId(resolvedTurnId);
    }

    for (;;) {
      const next = await connection.nextNotification();
      if (next.done) break;
      const translated = translator.translateNotification(next.value);
      yield* translated.events;
      if (!translated.turnCompleted) continue;
      yield* translator.completeTurn(
        translated.turnCompleted,
        getStopReason() ?? undefined,
      );
      return;
    }

    const stopReason = getStopReason();
    yield* translator.finish(stopReason ?? 'failed');
  } catch (error) {
    const stopReason = getStopReason();
    if (stopReason === 'interrupted') {
      yield* translator.finish('interrupted');
    } else {
      const detail = error instanceof Error ? error.message : String(error);
      yield* translator.fail(`codex app-server failed: ${detail}`);
    }
  } finally {
    await connection.close(stopGraceMs);
  }
}

/** 从 thread/start 或 thread/resume 响应中提取 thread ID。 */
function extractThreadId(value: unknown): string | undefined {
  const result = recordValue(value);
  const thread = recordValue(result?.thread);
  return stringValue(thread?.id ?? result?.id);
}

/** 从 turn/start 响应中提取 turn ID。 */
function extractTurnId(value: unknown): string | undefined {
  const result = recordValue(value);
  const turn = recordValue(result?.turn);
  return stringValue(turn?.id ?? result?.turnId);
}

/** 判断未知值是否为普通对象。 */
function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 从未知值读取非空字符串。 */
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** 延迟指定毫秒数，用于中断请求和进程关闭竞速。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
