/**
 * 本文件提供跨平台的子进程树终止能力。
 *
 * Windows 的 `ChildProcess.kill()` 默认只终止直接子进程，Codex app-server
 * 还可能继续保留由 CLI 创建的后代进程；因此生产适配器必须通过 taskkill
 * 递归回收整个 PID 树。Unix 平台则先发送 SIGTERM，超时后发送 SIGKILL。
 */

import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 终止一个子进程及其后代，并在宽限期后强制回收。 */
export async function terminateProcessTree(
  child: ChildProcess,
  options: { graceMs?: number; forceWaitMs?: number } = {},
): Promise<void> {
  if (isExited(child)) return;
  const graceMs = Math.max(0, options.graceMs ?? 2_000);
  const forceWaitMs = Math.max(0, options.forceWaitMs ?? 500);
  const exited = waitForChildExit(child, graceMs);

  if (process.platform === 'win32' && child.pid) {
    await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
    }).catch(() => {
      if (!isExited(child)) child.kill('SIGTERM');
    });
  } else {
    child.kill('SIGTERM');
  }

  if (await exited) return;
  if (!isExited(child)) child.kill('SIGKILL');
  await waitForChildExit(child, forceWaitMs);
}

/** 判断子进程是否已经报告退出。 */
function isExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** 等待子进程退出，超时后返回 false。 */
function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (isExited(child)) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (result: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      child.removeListener('close', onClose);
      resolve(result);
    };
    const onExit = (): void => finish(true);
    const onClose = (): void => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
    child.once('close', onClose);
  });
}
