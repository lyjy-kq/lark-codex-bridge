/**
 * 本文件定义项目注册、聊天绑定和 Codex 角色 thread 使用的共享类型。
 *
 * 项目路径只来自本地注册表；聊天消息只能选择已登记的项目名称或 ID，
 * 不能把任意字符串直接转换为工作目录。角色 thread 以项目和角色为键，
 * 从而把规划、实施和审查上下文隔离开来。
 */

/** 项目内支持的 Codex 工作角色。 */
export type ProjectRole = 'planner' | 'implementer' | 'reviewer';

/** 项目角色的固定展示顺序。 */
export const PROJECT_ROLES: readonly ProjectRole[] = [
  'planner',
  'implementer',
  'reviewer',
];

/** 本地注册项目的持久化记录。 */
export interface ProjectRecord {
  /** 项目的稳定随机 ID。 */
  id: string;
  /** 面向用户展示和命令查找的项目名称。 */
  name: string;
  /** 已经 realpath 校验过的项目目录。 */
  cwdRealpath: string;
  /** 是否允许新消息继续访问该项目。 */
  enabled: boolean;
  /** 是否允许 implementer 角色使用项目写权限。 */
  implementerWrite: boolean;
  /** 项目首次登记时间。 */
  createdAt: number;
  /** 项目最近一次状态变更时间。 */
  updatedAt: number;
}

/** 一个项目角色对应的 Codex thread 状态。 */
export interface ProjectRoleThread {
  /** Codex 原生 thread ID。 */
  threadId: string;
  /** thread 的模型覆盖；null 表示明确跟随 Codex 默认模型。 */
  model?: string | null;
  /** thread 的推理强度覆盖；null 表示明确跟随当前模型默认强度。 */
  reasoningEffort?: string | null;
  /** 该角色最近一次运行结果摘要，用于异常恢复诊断。 */
  lastSummary?: string;
  /** thread 状态最近更新时间。 */
  updatedAt: number;
}

/** 一个聊天 scope 解析后的项目运行路由。 */
export interface ProjectRoute {
  /** 已登记的项目。 */
  project: ProjectRecord;
  /** 当前聊天 scope 使用的角色。 */
  role: ProjectRole;
  /** 当前角色已经创建的 Codex thread。 */
  threadId?: string;
  /** 当前角色 thread 的模型覆盖。 */
  threadModel?: string | null;
  /** 当前角色 thread 的推理强度覆盖。 */
  threadReasoningEffort?: string | null;
  /** 当前角色 thread 最近一次运行摘要。 */
  lastSummary?: string;
}

/** 项目路由查询结果，区分未绑定和绑定失效。 */
export type ProjectRouteResolution =
  | { ok: true; route?: ProjectRoute }
  | {
      ok: false;
      code: 'project-not-found' | 'project-disabled' | 'project-path-invalid';
      userVisible: string;
    };

/** 判断输入是否为受支持的项目角色。 */
export function isProjectRole(value: string): value is ProjectRole {
  return (PROJECT_ROLES as readonly string[]).includes(value);
}
