/**
 * 本文件保留 CodexAdapter 的稳定导出名称。
 *
 * 实际运行实现已经迁移到 app-server 适配器，调用方无需修改原有的
 * AgentAdapter 依赖即可使用 Codex 的 thread、turn 和原生历史能力。
 */

export {
  CodexAppServerAdapter as CodexAdapter,
} from './app-server-adapter';
export type {
  CodexAppServerAdapterOptions as CodexAdapterOptions,
} from './app-server-adapter';
