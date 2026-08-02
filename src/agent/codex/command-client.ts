/**
 * 本文件封装 Codex app-server 的非回合管理接口。
 *
 * 命令客户端只负责原生 thread、model 和 goal 操作，不启动 turn，也不
 * 直接执行用户提供的路径或命令。每个管理操作使用一个短生命周期连接，
 * 通过统一 RPC 工厂完成初始化、响应匹配、未知请求拒绝和进程清理。
 */

import type { SandboxMode } from '../../config/profile-schema';
import { buildBridgeSystemPrompt } from '../bridge-system-prompt';
import type {
  NativeCommandClient,
  NativeGoalSummary,
  NativeModelSummary,
  NativeThreadSettingsUpdate,
  NativeThreadStartSource,
} from '../native-commands';
import {
  buildInitializedNotification,
  buildInitializeRequest,
  buildThreadRequest,
} from './app-server';
import {
  withCodexAppServerRpc,
  type CodexAppServerRpcConnection,
  type CodexAppServerRpcOptions,
} from './app-server-adapter';
import type { LarkChannelEnvContext } from '../lark-channel-env';

/** 描述管理客户端创建 app-server 连接所需的配置。 */
export interface CodexThreadCommandClientOptions {
  /** Codex CLI 可执行文件路径。 */
  binary: string;
  /** 管理请求使用的绝对工作目录。 */
  cwd: string;
  /** 当前 profile 的状态目录。 */
  profileStateDir: string;
  /** Codex thread 使用的沙箱级别。 */
  sandbox: SandboxMode;
  /** 可选的 Codex home 覆盖。 */
  codexHome?: string;
  /** 是否继承当前用户的 Codex home。 */
  inheritCodexHome?: boolean;
  /** 传递给 Codex 子进程的桥接器环境。 */
  larkChannel?: LarkChannelEnvContext;
  /** 注入到新 thread 的桥接器系统说明。 */
  systemPrompt?: string;
  /** RPC 请求超时时间。 */
  requestTimeoutMs?: number;
}

/** 表示 Codex 原生模型列表中桥接器需要展示的字段。 */
/** Codex 模型摘要的兼容名称。 */
export type CodexModelSummary = NativeModelSummary;

/** 表示 Codex 原生 goal 的用户可见字段。 */
/** Codex goal 摘要的兼容名称。 */
export type CodexGoalSummary = NativeGoalSummary;

/** 描述桥接器支持的 Codex thread 原生命令。 */
/** Codex 原生命令客户端的兼容名称。 */
export interface CodexThreadCommandClient extends NativeCommandClient {}

/** 实现 Codex 原生管理接口的短连接客户端。 */
export class CodexAppServerCommandClient implements CodexThreadCommandClient {
  /** 保存 app-server 连接配置。 */
  private readonly options: CodexThreadCommandClientOptions;

  /** 创建管理客户端。 */
  public constructor(options: CodexThreadCommandClientOptions) {
    this.options = options;
  }

  /** 查询当前 Codex profile 可用的模型列表。 */
  public async listModels(): Promise<CodexModelSummary[]> {
    const result = await this.request('model/list', {
      limit: 100,
      includeHidden: false,
    });
    const record = recordValue(result);
    if (!Array.isArray(record?.data)) return [];
    return record.data
      .map((item) => normalizeModel(item))
      .filter((item): item is CodexModelSummary => Boolean(item));
  }

  /** 更新指定 thread 的模型；省略模型时恢复 Codex 默认模型。 */
  public async updateModel(threadId: string, model?: string): Promise<void> {
    await this.updateSettings(threadId, { model: model ?? null });
  }

  /** 更新指定 thread 的模型和推理强度；省略字段表示保留原设置。 */
  public async updateSettings(
    threadId: string,
    settings: NativeThreadSettingsUpdate,
  ): Promise<void> {
    await this.request(
      'thread/settings/update',
      buildThreadSettingsParams(threadId, settings),
      threadId,
    );
  }

  /** 获取指定 thread 的当前 goal。 */
  public async getGoal(threadId: string): Promise<CodexGoalSummary | undefined> {
    const result = await this.request('thread/goal/get', { threadId }, threadId);
    const goal = recordValue(recordValue(result)?.goal);
    return normalizeGoal(goal);
  }

  /** 设置指定 thread 的 goal，并要求 Codex 将其标记为 active。 */
  public async setGoal(
    threadId: string,
    objective: string,
  ): Promise<CodexGoalSummary | undefined> {
    const result = await this.request(
      'thread/goal/set',
      {
        threadId,
        objective,
        status: 'active',
      },
      threadId,
    );
    return normalizeGoal(recordValue(recordValue(result)?.goal));
  }

  /** 清除指定 thread 的 goal，并返回 Codex 报告的清除结果。 */
  public async clearGoal(threadId: string): Promise<boolean> {
    const result = await this.request('thread/goal/clear', { threadId }, threadId);
    return recordValue(result)?.cleared === true;
  }

  /** 创建一个原生 thread，不执行任何 turn。 */
  public async startThread(source: NativeThreadStartSource): Promise<string> {
    const request = buildThreadRequest(2, {
      cwd: this.options.cwd,
      sandbox: this.options.sandbox,
      ...(this.options.systemPrompt ?? buildBridgeSystemPrompt(undefined)
        ? { systemPrompt: this.options.systemPrompt ?? buildBridgeSystemPrompt(undefined) }
        : {}),
      sessionStartSource: source,
    });
    const result = await this.request(request.method, request.params);
    const thread = recordValue(recordValue(result)?.thread);
    const threadId = stringValue(thread?.id ?? recordValue(result)?.id);
    if (!threadId) throw new Error('codex app-server response did not include thread id');
    return threadId;
  }

  /**
   * 创建一个新 thread，并在同一 app-server 连接中写入初始模型设置。
   *
   * 失效的历史 thread 不能继续修改设置时，命令层使用此方法替换它；
   * 同一连接可避免新 thread 尚未加载就收到 settings 请求。
   *
   * @param source 新 thread 的原生会话来源。
   * @param settings 需要写入新 thread 的模型和推理强度设置。
   * @returns 已创建并完成设置的 Codex thread ID。
   */
  public async startThreadWithSettings(
    source: NativeThreadStartSource,
    settings: NativeThreadSettingsUpdate,
  ): Promise<string> {
    return this.withInitializedConnection(async (connection) => {
      const systemPrompt = this.options.systemPrompt ?? buildBridgeSystemPrompt(undefined);
      const request = buildThreadRequest(2, {
        cwd: this.options.cwd,
        sandbox: this.options.sandbox,
        systemPrompt,
        ...(typeof settings.model === 'string' ? { model: settings.model } : {}),
        sessionStartSource: source,
      });
      const result = await connection.request(request.method, request.params);
      const thread = recordValue(recordValue(result)?.thread);
      const threadId = stringValue(thread?.id ?? recordValue(result)?.id);
      if (!threadId) throw new Error('codex app-server response did not include thread id');

      const params = buildThreadSettingsParams(threadId, settings);
      if (Object.keys(params).length > 1) {
        await connection.request('thread/settings/update', params);
      }
      return threadId;
    });
  }

  /**
   * 在管理连接中加载已有 thread，供设置和 goal 操作使用。
   *
   * 真实 app-server 只在当前连接加载过 thread 后才会接受该 thread 的
   * 设置或 goal 请求；如果不先恢复，命令会返回 `thread not found`。
   */
  private async resumeThread(
    connection: CodexAppServerRpcConnection,
    threadId: string,
  ): Promise<void> {
    const systemPrompt = this.options.systemPrompt ?? buildBridgeSystemPrompt(undefined);
    const request = buildThreadRequest(1, {
      cwd: this.options.cwd,
      sandbox: this.options.sandbox,
      systemPrompt,
      threadId,
    });
    await connection.request(request.method, request.params);
  }

  /**
   * 在一个短连接中完成初始化并发送管理请求。
   *
   * @param method 需要调用的 JSON-RPC 方法。
   * @param params 方法参数。
   * @param threadId 可选的目标 thread；存在时先在同一连接中恢复该 thread。
   * @returns app-server 返回的结果对象。
   */
  private async request(
    method: string,
    params: Record<string, unknown>,
    threadId?: string,
  ): Promise<unknown> {
    return this.withInitializedConnection(async (connection) => {
      if (threadId) {
        await this.resumeThread(connection, threadId);
      }
      return connection.request(method, params);
    });
  }

  /**
   * 启动、初始化并在短生命周期连接中执行一组相关 RPC 请求。
   *
   * @param callback 使用已完成初始化的连接执行操作的回调。
   * @returns 回调返回的异步结果。
   */
  private async withInitializedConnection<T>(
    callback: (connection: CodexAppServerRpcConnection) => Promise<T>,
  ): Promise<T> {
    const connectionOptions: CodexAppServerRpcOptions = {
      binary: this.options.binary,
      cwd: this.options.cwd,
      profileStateDir: this.options.profileStateDir,
      ...(this.options.codexHome ? { codexHome: this.options.codexHome } : {}),
      ...(this.options.inheritCodexHome !== undefined
        ? { inheritCodexHome: this.options.inheritCodexHome }
        : {}),
      ...(this.options.larkChannel ? { larkChannel: this.options.larkChannel } : {}),
      ...(this.options.requestTimeoutMs
        ? { requestTimeoutMs: this.options.requestTimeoutMs }
        : {}),
    };
    return withCodexAppServerRpc(connectionOptions, async (connection) => {
      const initialize = buildInitializeRequest(1);
      await connection.request(initialize.method, initialize.params);
      const initialized = buildInitializedNotification();
      connection.notify(initialized.method, initialized.params);
      return callback(connection);
    });
  }
}

/** 将未知值转换为普通对象。 */
function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 将未知值转换为非空字符串。 */
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * 构造 `thread/settings/update` 所需的请求参数。
 *
 * @param threadId 要更新的 Codex thread ID。
 * @param settings 需要更新的模型和推理强度字段。
 * @returns 可直接发送给 app-server 的参数对象。
 */
function buildThreadSettingsParams(
  threadId: string,
  settings: NativeThreadSettingsUpdate,
): Record<string, unknown> {
  const params: Record<string, unknown> = { threadId };
  if (Object.prototype.hasOwnProperty.call(settings, 'model')) {
    params.model = settings.model;
  }
  if (Object.prototype.hasOwnProperty.call(settings, 'reasoningEffort')) {
    params.effort = settings.reasoningEffort;
  }
  return params;
}

/** 将未知模型对象规范化为桥接器展示结构。 */
function normalizeModel(value: unknown): CodexModelSummary | undefined {
  const record = recordValue(value);
  const id = stringValue(record?.id ?? record?.model);
  if (!id) return undefined;
  const supportedReasoningEfforts = Array.isArray(record?.supportedReasoningEfforts)
    ? record.supportedReasoningEfforts
        .map((item) => normalizeReasoningEffort(item))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
    : undefined;
  const defaultReasoningEffort = stringValue(record?.defaultReasoningEffort);
  return {
    id,
    ...(stringValue(record?.model) ? { model: stringValue(record?.model) } : {}),
    ...(stringValue(record?.displayName) ? { displayName: stringValue(record?.displayName) } : {}),
    ...(stringValue(record?.description) ? { description: stringValue(record?.description) } : {}),
    ...(typeof record?.isDefault === 'boolean' ? { isDefault: record.isDefault } : {}),
    ...(typeof record?.hidden === 'boolean' ? { hidden: record.hidden } : {}),
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    ...(supportedReasoningEfforts?.length ? { supportedReasoningEfforts } : {}),
  };
}

/** 将未知推理强度对象规范化为桥接器展示结构。 */
function normalizeReasoningEffort(
  value: unknown,
): { reasoningEffort: string; description?: string } | undefined {
  const record = recordValue(value);
  const reasoningEffort = stringValue(record?.reasoningEffort ?? record?.effort);
  if (!reasoningEffort) return undefined;
  const description = stringValue(record?.description);
  return {
    reasoningEffort,
    ...(description ? { description } : {}),
  };
}

/** 将未知 goal 对象规范化为桥接器展示结构。 */
function normalizeGoal(value: Record<string, unknown> | undefined): CodexGoalSummary | undefined {
  const threadId = stringValue(value?.threadId);
  const objective = stringValue(value?.objective);
  const status = stringValue(value?.status);
  if (!threadId || !objective || !status) return undefined;
  return {
    threadId,
    objective,
    status,
    ...(typeof value?.tokenBudget === 'number' ? { tokenBudget: value.tokenBudget } : {}),
    ...(typeof value?.tokensUsed === 'number' ? { tokensUsed: value.tokensUsed } : {}),
    ...(typeof value?.updatedAt === 'number' ? { updatedAt: value.updatedAt } : {}),
  };
}
