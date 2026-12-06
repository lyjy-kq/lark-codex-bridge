/**
 * 渲染进程预加载脚本。
 *
 * 功能：通过 contextBridge 暴露最小化 API，让日志界面只能调用托盘主进程
 * 允许的命令，不向网页开放 Node.js 能力。
 */

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 注册日志推送监听，并返回取消监听函数。
 *
 * @param {Function} callback 收到日志条目时回调。
 * @returns {Function} 取消监听的清理函数。
 */
function subscribeLog(callback) {
  const listener = (_event, entry) => callback(entry);
  ipcRenderer.on('log:append', listener);
  return () => ipcRenderer.removeListener('log:append', listener);
}

/**
 * 注册状态推送监听，并返回取消监听函数。
 *
 * @param {Function} callback 收到状态快照时回调。
 * @returns {Function} 取消监听的清理函数。
 */
function subscribeState(callback) {
  const listener = (_event, state) => callback(state);
  ipcRenderer.on('state:update', listener);
  return () => ipcRenderer.removeListener('state:update', listener);
}

/**
 * 注册清空日志事件监听，并返回取消监听函数。
 *
 * @param {Function} callback 收到清空事件时回调。
 * @returns {Function} 取消监听的清理函数。
 */
function subscribeClear(callback) {
  const listener = () => callback();
  ipcRenderer.on('logs:clear', listener);
  return () => ipcRenderer.removeListener('logs:clear', listener);
}

/**
 * 注册网页端地址推送监听，并返回取消监听函数。
 *
 * @param {Function} callback 收到控制台地址时回调。
 * @returns {Function} 取消监听的清理函数。
 */
function subscribeConsoleUrl(callback) {
  const listener = (_event, url) => callback(url);
  ipcRenderer.on('console:url', listener);
  return () => ipcRenderer.removeListener('console:url', listener);
}

// 暴露给渲染进程的 API 只包含当前日志窗口需要的方法。
contextBridge.exposeInMainWorld('trayApi', {
  start: () => ipcRenderer.invoke('bridge:start'),
  stop: () => ipcRenderer.invoke('bridge:stop'),
  openLogs: () => ipcRenderer.invoke('logs:open'),
  openConsole: () => ipcRenderer.invoke('console:open'),
  openInit: () => ipcRenderer.invoke('init:open'),
  clearLogs: () => ipcRenderer.invoke('logs:clear'),
  hide: () => ipcRenderer.invoke('window:hide'),
  getState: () => ipcRenderer.invoke('state:get'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('autostart:set', enabled),
  onLog: subscribeLog,
  onState: subscribeState,
  onClear: subscribeClear,
  onConsoleUrl: subscribeConsoleUrl,
});
