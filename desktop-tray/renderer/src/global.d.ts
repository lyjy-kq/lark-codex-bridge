/**
 * 渲染进程全局类型声明。
 *
 * 功能：为 preload 暴露的 window.trayApi 提供 TypeScript 类型，保证前端调用安全。
 */

/** 日志条目类型，主进程推送的数据结构。 */
interface TrayLogEntry {
  id: string;
  ts: string;
  level: 'info' | 'warn' | 'error' | 'system';
  phase: string;
  event: string;
  message: string;
}

/** 托盘运行状态快照。 */
interface TrayState {
  running: boolean;
  consoleUrl: string | null;
  logsDir: string;
  version: string;
  autostart: boolean;
}

/** preload 暴露给渲染进程的最小 API。 */
interface TrayApi {
  start: () => Promise<unknown>;
  stop: () => Promise<unknown>;
  openLogs: () => Promise<unknown>;
  openConsole: () => Promise<unknown>;
  openInit: () => Promise<unknown>;
  clearLogs: () => Promise<unknown>;
  hide: () => Promise<unknown>;
  getState: () => Promise<TrayState>;
  setAutoLaunch: (enabled: boolean) => Promise<boolean>;
  onLog: (callback: (entry: TrayLogEntry) => void) => () => void;
  onState: (callback: (state: TrayState) => void) => () => void;
  onClear: (callback: () => void) => () => void;
  onConsoleUrl: (callback: (url: string) => void) => () => void;
}

interface Window {
  trayApi: TrayApi;
}
