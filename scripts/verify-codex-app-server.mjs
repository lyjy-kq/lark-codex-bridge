/**
 * 本文件验证本机 Codex app-server 的真实 JSON-RPC 契约。
 *
 * 脚本使用临时工作目录和当前用户已有的 Codex 登录状态，覆盖初始化、
 * 模型查询、goal、模型设置、连续回合、thread 恢复、clear 来源和真实中断。
 * 输出只包含脱敏状态，不打印 token、环境变量、完整 thread ID 或模型响应正文。
 */

import { execFile as execFileCallback, spawn } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 将 Node 回调式 execFile 转换为 Promise 接口。 */
const execFile = promisify(execFileCallback);

/** 真实验收脚本的命令行选项。 */
const options = parseArguments(process.argv.slice(2));

/** 真实验收过程中统一使用的临时工作目录。 */
const workingDirectory = await mkdtemp(join(tmpdir(), 'lark-channel-bridge-codex-'));

/** 当前验收启动的 app-server 连接，便于 finally 阶段统一清理。 */
const connections = new Set();

/** 记录每个验收项的最终状态。 */
const checks = [];

/**
 * 执行完整真实验收并负责清理临时资源。
 *
 * @returns {Promise<void>} 验收结束后的异步结果。
 */
async function main() {
  try {
    const binary = await resolveCodexBinary(options.binary);
    console.log(`Codex binary: ${binaryName(binary)}`);
    console.log(`Codex version: ${await readCodexVersion(binary)}`);

    const management = await verifyManagementProtocol(binary);
    checks.push(...management);

    const continuity = await verifyContinuousTurns(binary);
    checks.push(...continuity);

    if (!options.skipInterrupt) {
      const interruption = await verifyRealInterrupt(binary);
      checks.push(interruption);
    }
  } catch (error) {
    checks.push({ name: 'probe startup', status: 'fail', detail: safeErrorMessage(error) });
  } finally {
    await closeAllConnections();
    if (!options.keepCwd) {
      checks.push(await removeWorkingDirectory(workingDirectory));
    }
  }

  printSummary(checks);
}

/**
 * 重试删除真实验收创建的临时工作目录，避免 Windows 进程退出延迟造成误报。
 *
 * @param {string} directory 仅由本脚本创建的临时工作目录。
 * @returns {Promise<{name: string, status: string, detail: string}>} 清理结果。
 */
async function removeWorkingDirectory(directory) {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 2,
        retryDelay: 250,
      });
      return pass('temporary workspace cleanup', '临时工作目录已清理');
    } catch (error) {
      if (attempt < maxAttempts) {
        await delay(500);
        continue;
      }
      return fail('temporary workspace cleanup', `临时工作目录清理失败：${safeErrorMessage(error)}`);
    }
  }
  return fail('temporary workspace cleanup', '临时工作目录清理失败');
}

/**
 * 解析真实验收命令行参数。
 *
 * @param {string[]} argumentsList 用户传入的参数列表。
 * @returns {{ binary?: string, skipInterrupt: boolean, keepCwd: boolean }} 解析结果。
 */
function parseArguments(argumentsList) {
  const result = { skipInterrupt: false, keepCwd: false };
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (argument === '--binary') {
      const value = argumentsList[index + 1];
      if (!value) throw new Error('--binary requires a path');
      result.binary = value;
      index += 1;
      continue;
    }
    if (argument === '--skip-interrupt') {
      result.skipInterrupt = true;
      continue;
    }
    if (argument === '--keep-cwd') {
      result.keepCwd = true;
      continue;
    }
    if (argument === '--help' || argument === '-h') {
      console.log('用法：pnpm verify:codex-real [--binary <codex路径>] [--skip-interrupt] [--keep-cwd]');
      process.exit(0);
    }
    throw new Error(`unknown option: ${argument}`);
  }
  return result;
}

/**
 * 解析可执行的 Codex 文件路径。
 *
 * @param {string | undefined} explicitPath 用户显式指定的路径。
 * @returns {Promise<string>} 可供 Node 子进程启动的路径。
 */
async function resolveCodexBinary(explicitPath) {
  const requested = explicitPath ?? process.env.CODEX_BINARY;
  if (requested) {
    await access(requested);
    return requested;
  }

  const command = process.platform === 'win32' ? 'where.exe' : 'which';
  const { stdout } = await execFile(command, ['codex'], { windowsHide: true });
  const discovered = stdout
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean);
  for (const candidate of discovered) {
    const paths = [
      `${candidate}.exe`,
      `${candidate}.cmd`,
      candidate,
    ];
    for (const path of paths) {
      if (/\.(ps1|sh)$/i.test(path)) continue;
      try {
        await access(path);
        return path;
      } catch {
        // 继续尝试 where 输出对应的其他 Windows 扩展名。
      }
    }
  }
  throw new Error('无法找到可执行的 codex，请使用 --binary 指定 codex.exe 或 codex.cmd。');
}

/**
 * 读取 Codex 版本并只保留第一行文本。
 *
 * @param {string} binary Codex 可执行文件路径。
 * @returns {Promise<string>} 脱敏后的版本文本。
 */
async function readCodexVersion(binary) {
  const result = await runCommand(binary, ['--version'], workingDirectory);
  const firstLine = result.stdout.split(/\r?\n/).find((value) => value.trim());
  if (!firstLine) throw new Error('codex --version 没有返回版本');
  return firstLine.trim().slice(0, 120);
}

/**
 * 验证初始化、模型、goal、模型设置、thread 恢复和 clear 来源。
 *
 * @param {string} binary Codex 可执行文件路径。
 * @returns {Promise<Array<{name: string, status: string, detail: string}>>} 检查结果。
 */
async function verifyManagementProtocol(binary) {
  const result = [];
  const connection = await createConnection(binary);
  try {
    await initialize(connection);
    result.push(pass('initialize', 'JSON-RPC 初始化成功'));

    const models = await connection.request('model/list', { limit: 100, includeHidden: false });
    const modelItems = Array.isArray(models?.data) ? models.data : [];
    if (modelItems.length === 0) {
      result.push(fail('model/list', '没有返回可用模型'));
    } else {
      result.push(pass('model/list', `返回 ${modelItems.length} 个模型`));
    }

    const thread = await startThread(connection, 'startup', 'read-only');
    result.push(pass('thread/start', '持久 thread 创建成功'));

    const firstModel = modelItems.find((item) => typeof item?.id === 'string' || typeof item?.model === 'string');
    if (firstModel) {
      const model = firstModel.id ?? firstModel.model;
      await connection.request('thread/settings/update', { threadId: thread.id, model });
      await connection.request('thread/settings/update', { threadId: thread.id, model: null });
      result.push(pass('thread/settings/update', '模型设置和恢复默认成功'));
    }

    await connection.request('thread/goal/set', {
      threadId: thread.id,
      objective: 'lark-channel-bridge real app-server verification',
      status: 'active',
    });
    const goal = await connection.request('thread/goal/get', { threadId: thread.id });
    if (typeof goal?.goal?.objective !== 'string') {
      result.push(fail('thread/goal', 'goal 设置后无法查询'));
    } else {
      await connection.request('thread/goal/clear', { threadId: thread.id });
      result.push(pass('thread/goal', 'goal 查询、设置和清除成功'));
    }

    await connection.close();
    const resumed = await createConnection(binary);
    try {
      await initialize(resumed);
      const response = await resumed.request('thread/resume', {
        threadId: thread.id,
        cwd: workingDirectory,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        excludeTurns: true,
      });
      if (response?.thread?.id !== thread.id) {
        result.push(fail('thread/resume', '恢复响应中的 thread ID 不匹配'));
      } else {
        result.push(pass('thread/resume', '持久 thread 恢复成功'));
      }

      const cleared = await startThread(resumed, 'clear', 'read-only');
      if (cleared.id === thread.id) {
        result.push(fail('sessionStartSource=clear', 'clear 来源复用了旧 thread'));
      } else {
        result.push(pass('sessionStartSource=clear', 'clear 来源创建了新 thread'));
      }
    } finally {
      await resumed.close();
    }
  } finally {
    await connection.close();
  }
  return result;
}

/**
 * 验证同一个持久 thread 可以连续完成两个回合。
 *
 * @param {string} binary Codex 可执行文件路径。
 * @returns {Promise<Array<{name: string, status: string, detail: string}>>} 检查结果。
 */
async function verifyContinuousTurns(binary) {
  const connection = await createConnection(binary);
  try {
    await initialize(connection);
    const thread = await startThread(connection, 'startup', 'read-only');
    const first = await runTurn(connection, thread.id, 'Reply with exactly READY. Do not use tools.');
    const second = await runTurn(connection, thread.id, 'Reply with exactly SECOND. Do not use tools.');
    if (first.status !== 'completed' || second.status !== 'completed') {
      return [fail('continuous turns', `回合状态为 ${first.status}/${second.status}`)];
    }
    return [pass('continuous turns', '同一 thread 连续两轮均完成')];
  } finally {
    await connection.close();
  }
}

/**
 * 验证真实 turn/interrupt 能在长回合执行期间生效。
 *
 * @param {string} binary Codex 可执行文件路径。
 * @returns {Promise<{name: string, status: string, detail: string}>} 检查结果。
 */
async function verifyRealInterrupt(binary) {
  const connection = await createConnection(binary);
  try {
    await initialize(connection);
    const thread = await startThread(connection, 'startup', 'workspace-write');
    const started = await connection.request('turn/start', {
      threadId: thread.id,
      input: [{
        type: 'text',
        text: '在当前工作目录执行一个不会修改文件、至少等待 15 秒的命令（例如 PowerShell Start-Sleep -Seconds 15），命令完成前不要输出最终答复。',
        text_elements: [],
      }],
    });
    const turnId = started?.turn?.id;
    if (typeof turnId !== 'string') return fail('turn/interrupt', 'turn/start 没有返回 turn ID');

    await delay(1200);
    try {
      await connection.request('turn/interrupt', { threadId: thread.id, turnId });
    } catch {
      return fail('turn/interrupt', 'Codex 拒绝了中断请求');
    }
    const completed = await connection.waitForNotification(
      (message) => message?.method === 'turn/completed' && message?.params?.threadId === thread.id,
      30_000,
    );
    const status = completed?.params?.turn?.status;
    return status === 'interrupted'
      ? pass('turn/interrupt', '真实长回合已被中断')
      : fail('turn/interrupt', `终止状态为 ${String(status ?? 'unknown')}`);
  } finally {
    await connection.close();
  }
}

/**
 * 创建并初始化一个 app-server JSON-RPC 连接。
 *
 * @param {string} binary Codex 可执行文件路径。
 * @returns {Promise<RpcConnection>} 已启动的连接。
 */
async function createConnection(binary) {
  const connection = new RpcConnection(binary, workingDirectory);
  connections.add(connection);
  return connection;
}

/** 向 app-server 发送初始化请求和 initialized 通知。 */
async function initialize(connection) {
  await connection.request('initialize', {
    clientInfo: {
      name: 'lark-channel-bridge-real-verifier',
      title: 'Lark Channel Bridge real verifier',
      version: '0.6.4',
    },
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  connection.notify('initialized', {});
}

/** 创建一个持久 Codex thread，并返回脱敏无关的原始 ID供后续请求使用。 */
async function startThread(connection, source, sandbox) {
  const response = await connection.request('thread/start', {
    cwd: workingDirectory,
    sandbox,
    approvalPolicy: 'never',
    ephemeral: false,
    sessionStartSource: source,
    threadSource: 'lark-channel-bridge-real-verifier',
  });
  const id = response?.thread?.id;
  if (typeof id !== 'string' || !id) throw new Error('thread/start 没有返回 thread ID');
  return { id };
}

/** 启动一个回合并等待对应的 turn/completed 通知。 */
async function runTurn(connection, threadId, prompt) {
  const response = await connection.request('turn/start', {
    threadId,
    input: [{ type: 'text', text: prompt, text_elements: [] }],
  });
  const turnId = response?.turn?.id;
  const completed = await connection.waitForNotification(
    (message) => message?.method === 'turn/completed' && (
      message?.params?.threadId === threadId ||
      (typeof turnId === 'string' && message?.params?.turn?.id === turnId)
    ),
    90_000,
  );
  return { status: completed?.params?.turn?.status ?? 'unknown' };
}

/** 关闭所有验收连接，确保脚本不会留下 app-server 孤儿进程。 */
async function closeAllConnections() {
  for (const connection of connections) {
    await connection.close();
  }
}

/** 运行版本命令并返回标准输出；失败时不传播原始 stderr。 */
async function runCommand(binary, argumentsList, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawnCodex(binary, argumentsList, cwd);
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve({ stdout });
      else reject(new Error(`codex 命令失败，退出码 ${String(code)}`));
    });
  });
}

/** 启动 Codex 子进程并在 Windows 下兼容 cmd 包装器。 */
function spawnCodex(binary, argumentsList, cwd) {
  return spawn(binary, argumentsList, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary),
  });
}

/**
 * 终止验收脚本自己启动的子进程，并在 Windows 下递归清理整个 PID 树。
 *
 * @param {import('node:child_process').ChildProcess} child 验收脚本启动的子进程。
 * @returns {Promise<void>} 终止操作完成后的 Promise。
 */
async function terminateChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => {
    child.once('exit', () => resolve(true));
  });

  if (process.platform === 'win32' && child.pid) {
    await execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
    }).catch(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    });
  } else {
    child.kill('SIGTERM');
  }

  const stopped = await Promise.race([exited, delay(2_000).then(() => false)]);
  if (stopped === false && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([exited, delay(500)]);
  }
}

/** 表示一个 app-server JSON-RPC 连接及其待处理请求。 */
class RpcConnection {
  /** 当前 app-server 子进程。 */
  child;
  /** stdout 行读取器。 */
  readline;
  /** 待处理 JSON-RPC 请求。 */
  pending = new Map();
  /** 尚未消费的服务端通知。 */
  notifications = [];
  /** 等待特定通知的调用者。 */
  notificationWaiters = [];
  /** 下一个请求 ID。 */
  nextRequestId = 1;
  /** 是否已开始关闭。 */
  closing = false;
  /** 共享关闭 Promise。 */
  closePromise;

  /** 创建 app-server 子进程并安装 IO 处理器。 */
  constructor(binary, cwd) {
    this.child = spawnCodex(binary, ['app-server', '--listen', 'stdio://'], cwd);
    this.readline = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.readline.on('line', (line) => this.handleLine(line));
    this.child.on('error', (error) => this.fail(error));
    this.child.on('exit', (code) => this.handleExit(code));
  }

  /** 发送 JSON-RPC 请求并等待响应。 */
  request(method, params) {
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`app-server 请求超时：${method}`));
      }, 30_000);
      this.pending.set(String(id), { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  /** 发送 JSON-RPC 通知。 */
  notify(method, params) {
    this.write({ method, params });
  }

  /** 等待符合条件的服务端通知。 */
  waitForNotification(predicate, timeoutMs) {
    const index = this.notifications.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.notifications.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.notificationWaiters = this.notificationWaiters.filter((item) => item.timer !== timer);
        reject(new Error('等待 app-server 通知超时'));
      }, timeoutMs);
      this.notificationWaiters.push({ predicate, resolve, reject, timer });
    });
  }

  /** 关闭 app-server 子进程并等待其退出。 */
  close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.readline.close();
    this.closePromise = terminateChild(this.child);
    return this.closePromise;
  }

  /** 解析一行 stdout 并分发 JSON-RPC 响应或通知。 */
  handleLine(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.id !== undefined && typeof message.method === 'string') {
      this.respondToServerRequest(message);
      return;
    }
    if (message?.id !== undefined) {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      this.pending.delete(String(message.id));
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(String(message.error.message ?? 'RPC error')));
      else pending.resolve(message.result);
      return;
    }
    this.dispatchNotification(message);
  }

  /** 拒绝所有验收脚本不支持的服务端交互请求。 */
  respondToServerRequest(request) {
    const method = request.method;
    const result = method.includes('Approval')
      ? { decision: 'decline' }
      : method.includes('permissions')
        ? { permissions: {}, scope: 'turn', strictAutoReview: false }
        : method.includes('requestUserInput')
          ? { answers: {} }
          : method.includes('elicitation')
            ? { action: 'decline' }
            : undefined;
    const response = result
      ? { id: request.id, result }
      : { id: request.id, error: { code: -32601, message: 'real verifier does not support this request' } };
    this.write(response);
  }

  /** 将通知交给等待者或保存到通知队列。 */
  dispatchNotification(message) {
    for (let index = 0; index < this.notificationWaiters.length; index += 1) {
      const waiter = this.notificationWaiters[index];
      if (!waiter.predicate(message)) continue;
      this.notificationWaiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    this.notifications.push(message);
  }

  /** 处理子进程异常，拒绝所有未完成操作。 */
  fail(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.notificationWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.notificationWaiters = [];
  }

  /** 处理子进程退出，避免误把主动关闭报告为验收失败。 */
  handleExit(code) {
    if (this.closing) return;
    this.fail(new Error(`app-server 非预期退出，退出码 ${String(code)}`));
  }

  /** 向 app-server 写入一行 JSON。 */
  write(message) {
    if (this.closing) throw new Error('app-server 连接已关闭');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
}

/** 等待指定毫秒数，用于给真实 turn 留出启动时间。 */
function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** 创建通过状态结果。 */
function pass(name, detail) {
  return { name, status: 'pass', detail };
}

/** 创建失败状态结果。 */
function fail(name, detail) {
  return { name, status: 'fail', detail };
}

/** 将异常转换为不包含原始环境内容的诊断文本。 */
function safeErrorMessage(error) {
  if (error instanceof Error) return error.message.slice(0, 300);
  return '未知错误';
}

/** 只展示可执行文件名，避免输出完整本机路径。 */
function binaryName(binary) {
  return binary.split(/[\\/]/).at(-1) ?? 'codex';
}

/** 打印脱敏后的验收汇总并设置脚本退出码。 */
function printSummary(results) {
  for (const result of results) {
    console.log(`${result.status === 'pass' ? 'PASS' : 'FAIL'} ${result.name}: ${result.detail}`);
  }
  const failed = results.filter((result) => result.status !== 'pass');
  console.log(`Summary: ${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) process.exitCode = 2;
}

await main();
