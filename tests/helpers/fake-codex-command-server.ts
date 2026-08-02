/**
 * 本文件提供用于命令集成测试的 Codex app-server 测试替身。
 *
 * 测试替身通过真实 Node 子进程实现 JSON-RPC over stdio，并把跨进程的
 * thread、model 和 goal 状态写入临时 JSON 文件，确保命令测试验证的是
 * CodexAppServerCommandClient 的真实启动、请求和清理路径。
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 描述测试替身记录的一次 JSON-RPC 请求。 */
export interface FakeCodexCommandRequest {
  /** 请求方法名。 */
  method: string;
  /** 请求参数；通知可能没有参数。 */
  params?: Record<string, unknown>;
}

/** 描述测试替身在多个 app-server 进程之间保存的状态。 */
export interface FakeCodexCommandState {
  /** 已收到的 JSON-RPC 请求。 */
  requests: FakeCodexCommandRequest[];
  /** 已创建的 thread 数量。 */
  threadStarts: number;
  /** 当前 thread 的 goal；null 表示没有 goal。 */
  goal: {
    threadId: string;
    objective: string;
    status: string;
  } | null;
  /** 已收到的 thread 模型设置。 */
  modelUpdates: Array<{
    threadId: string;
    model?: string | null;
    effort?: string | null;
  }>;
}

/** 描述测试替身的临时文件和可执行入口。 */
export interface FakeCodexCommandServer {
  /** 传给桥接器的 Codex binary；实际为 Node 可执行文件。 */
  binary: string;
  /** 测试替身 app-server 文件所在的工作目录。 */
  cwd: string;
  /** 测试 profile 状态目录。 */
  profileDir: string;
  /** 测试替身跨进程状态文件。 */
  statePath: string;
  /** 读取并解析当前测试替身状态。 */
  readState(): Promise<FakeCodexCommandState>;
  /** 删除测试替身的所有临时文件。 */
  cleanup(): Promise<void>;
}

/** 描述命令测试替身的可选异常行为。 */
export interface FakeCodexCommandServerOptions {
  /** 恢复这些 thread 时返回“thread not found”错误。 */
  unavailableThreadIds?: readonly string[];
}

/** 创建一个支持 model、goal 和 thread 管理请求的 app-server 测试替身。 */
export async function createFakeCodexCommandServer(
  options: FakeCodexCommandServerOptions = {},
): Promise<FakeCodexCommandServer> {
  const root = await mkdtemp(join(tmpdir(), 'bridge-codex-command-'));
  const cwd = join(root, 'workspace');
  const profileDir = join(root, 'profile');
  const scriptPath = join(cwd, 'app-server');
  const statePath = join(root, 'state.json');
  const initialState: FakeCodexCommandState = {
    requests: [],
    threadStarts: 0,
    goal: null,
    modelUpdates: [],
  };

  await import('node:fs/promises').then(async ({ mkdir }) => {
    await mkdir(cwd, { recursive: true });
    await mkdir(profileDir, { recursive: true });
  });
  await writeFile(statePath, `${JSON.stringify(initialState)}\n`, 'utf8');
  await writeFile(
    scriptPath,
    buildFakeServerScript(statePath, options.unavailableThreadIds ?? []),
    'utf8',
  );

  return {
    binary: process.execPath,
    cwd,
    profileDir,
    statePath,
    readState: async () => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          return JSON.parse(await readFile(statePath, 'utf8')) as FakeCodexCommandState;
        } catch (error) {
          if (attempt === 99) throw error;
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
      }
      throw new Error('fake Codex command state was not readable');
    },
    cleanup: async () => {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    },
  };
}

/**
 * 生成运行在 Node 子进程中的 app-server JSON-RPC 脚本。
 *
 * @param statePath 跨进程保存测试状态的 JSON 文件路径。
 * @param unavailableThreadIds 恢复时应报告不存在的 thread ID 列表。
 * @returns 可写入并由 Node 执行的测试替身源码。
 */
function buildFakeServerScript(
  statePath: string,
  unavailableThreadIds: readonly string[],
): string {
  return [
    'import { readFileSync, renameSync, writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    `const statePath = ${JSON.stringify(statePath)};`,
    `const unavailableThreadIds = new Set(${JSON.stringify(unavailableThreadIds)});`,
    'let state = JSON.parse(readFileSync(statePath, "utf8"));',
    'function reload() { state = JSON.parse(readFileSync(statePath, "utf8")); }',
    'function persist() {',
    '  const temporaryPath = statePath + ".tmp-" + process.pid;',
    '  writeFileSync(temporaryPath, JSON.stringify(state) + "\\n");',
    '  renameSync(temporaryPath, statePath);',
    '}',
    'const loadedThreads = new Set();',
    'function requireLoadedThread(request) {',
    '  const params = request.params || {};',
    '  const id = typeof params.threadId === "string" ? params.threadId : "";',
    '  if (!id || !loadedThreads.has(id)) {',
    '    fail(request, "thread not found: " + id);',
    '    return false;',
    '  }',
    '  return true;',
    '}',
    'function send(message) { process.stdout.write(JSON.stringify(message) + "\\n"); }',
    'function respond(request, result) { persist(); send({ id: request.id, result }); }',
    'function fail(request, message) { persist(); send({ id: request.id, error: { code: -32000, message } }); }',
    'function threadId(request) {',
    '  const params = request.params || {};',
    '  return typeof params.threadId === "string" ? params.threadId : "thread-clear-" + state.threadStarts;',
    '}',
    'const readline = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'readline.on("line", (line) => {',
    '  if (!line.trim()) return;',
    '  const request = JSON.parse(line);',
    '  reload();',
    '  state.requests.push({ method: request.method, params: request.params });',
    '  if (request.id === undefined) { persist(); return; }',
    '  if (request.method === "initialize") {',
    '    respond(request, { userAgent: "fake-codex-command-server" });',
    '  } else if (request.method === "model/list") {',
    '    respond(request, { data: [',
    '      { id: "gpt-live", model: "gpt-live", displayName: "Live model", isDefault: false, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Lower latency" }, { reasoningEffort: "medium", description: "Balanced" }, { reasoningEffort: "high", description: "Deeper reasoning" }] },',
    '      { id: "gpt-default", model: "gpt-default", displayName: "Default model", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Lower latency" }, { reasoningEffort: "medium", description: "Balanced" }, { reasoningEffort: "high", description: "Deeper reasoning" }] }',
    '    ] });',
    '  } else if (request.method === "thread/start") {',
    '    state.threadStarts += 1;',
    '    const id = "thread-clear-" + state.threadStarts;',
    '    loadedThreads.add(id);',
    '    respond(request, { thread: { id } });',
    '  } else if (request.method === "thread/resume") {',
    '    const id = threadId(request);',
    '    if (unavailableThreadIds.has(id)) {',
    '      fail(request, "thread not found: " + id);',
    '      return;',
    '    }',
    '    loadedThreads.add(id);',
    '    respond(request, { thread: { id } });',
    '  } else if (request.method === "thread/settings/update") {',
    '    if (!requireLoadedThread(request)) return;',
    '    const params = request.params || {};',
    '    const update = { threadId: String(params.threadId || "") };',
    '    if (Object.prototype.hasOwnProperty.call(params, "model")) update.model = params.model === null ? null : String(params.model || "");',
    '    if (Object.prototype.hasOwnProperty.call(params, "effort")) update.effort = params.effort === null ? null : String(params.effort || "");',
    '    state.modelUpdates.push(update);',
    '    respond(request, {});',
    '  } else if (request.method === "thread/goal/get") {',
    '    if (!requireLoadedThread(request)) return;',
    '    respond(request, { goal: state.goal });',
    '  } else if (request.method === "thread/goal/set") {',
    '    if (!requireLoadedThread(request)) return;',
    '    const params = request.params || {};',
    '    state.goal = {',
    '      threadId: String(params.threadId || ""),',
    '      objective: String(params.objective || ""),',
    '      status: String(params.status || "active")',
    '    };',
    '    respond(request, { goal: state.goal });',
    '  } else if (request.method === "thread/goal/clear") {',
    '    if (!requireLoadedThread(request)) return;',
    '    const cleared = state.goal !== null;',
    '    state.goal = null;',
    '    respond(request, { cleared });',
    '  } else {',
    '    fail(request, "unknown fake command method: " + request.method);',
    '  }',
    '  persist();',
    '});',
    'process.on("SIGTERM", () => { process.exit(0); });',
  ].join('\n');
}
