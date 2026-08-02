/**
 * 本文件定义代理原生命令的通用能力契约。
 *
 * 命令层只依赖这些抽象，不直接依赖某个代理的实现目录；具体代理可以
 * 根据自身协议提供模型、线程和目标管理能力，也可以不提供该能力。
 */

import type { CodexSandboxMode } from '../config/permissions';

/** 描述原生线程创建时允许使用的会话来源。 */
export type NativeThreadStartSource = 'startup' | 'clear';

/** 描述创建原生命令客户端时由命令层提供的运行参数。 */
export interface NativeCommandClientOptions {
  /** 原生命令操作使用的绝对工作目录。 */
  cwd: string;
  /** 原生命令创建新线程时使用的沙箱级别。 */
  sandbox: CodexSandboxMode;
}

/** 描述原生模型支持的单个推理强度。 */
export interface NativeReasoningEffortOption {
  /** Codex 模型支持的推理强度标识。 */
  reasoningEffort: string;
  /** 面向用户展示的推理强度说明。 */
  description?: string;
}

/** 描述原生模型列表中命令层需要展示的字段。 */
export interface NativeModelSummary {
  /** 模型唯一 ID。 */
  id: string;
  /** 代理返回的模型标识。 */
  model?: string;
  /** 面向用户展示的模型名称。 */
  displayName?: string;
  /** 面向用户展示的模型说明。 */
  description?: string;
  /** 是否为代理当前默认模型。 */
  isDefault?: boolean;
  /** 是否为隐藏模型。 */
  hidden?: boolean;
  /** 当前模型建议使用的默认推理强度。 */
  defaultReasoningEffort?: string;
  /** 当前模型支持的推理强度列表。 */
  supportedReasoningEfforts?: NativeReasoningEffortOption[];
}

/** 描述需要写入原生 thread 的模型和推理强度变更。 */
export interface NativeThreadSettingsUpdate {
  /** 模型覆盖；null 表示恢复代理默认模型，省略表示不修改模型。 */
  model?: string | null;
  /** 推理强度覆盖；null 表示恢复模型默认强度，省略表示不修改强度。 */
  reasoningEffort?: string | null;
}

/** 描述原生目标在命令层需要展示的字段。 */
export interface NativeGoalSummary {
  /** 目标所属的原生线程。 */
  threadId: string;
  /** 目标正文。 */
  objective: string;
  /** 目标当前状态。 */
  status: string;
  /** 可选的目标 token 预算。 */
  tokenBudget?: number;
  /** 已消耗的目标 token 数。 */
  tokensUsed?: number;
  /** 目标更新时间戳。 */
  updatedAt?: number;
}

/** 描述桥接器使用的代理原生命令客户端。 */
export interface NativeCommandClient {
  /** 查询代理当前可用模型。 */
  listModels(): Promise<NativeModelSummary[]>;
  /** 更新指定原生线程的模型设置。 */
  updateModel(threadId: string, model?: string): Promise<void>;
  /** 更新指定原生线程的模型和推理强度设置。 */
  updateSettings(threadId: string, settings: NativeThreadSettingsUpdate): Promise<void>;
  /** 查询指定原生线程的目标。 */
  getGoal(threadId: string): Promise<NativeGoalSummary | undefined>;
  /** 设置指定原生线程的活动目标。 */
  setGoal(threadId: string, objective: string): Promise<NativeGoalSummary | undefined>;
  /** 清除指定原生线程的目标。 */
  clearGoal(threadId: string): Promise<boolean>;
  /** 创建一个不启动回合的原生线程。 */
  startThread(source: NativeThreadStartSource): Promise<string>;
  /** 创建原生线程并在同一连接内写入初始模型设置。 */
  startThreadWithSettings(
    source: NativeThreadStartSource,
    settings: NativeThreadSettingsUpdate,
  ): Promise<string>;
}
