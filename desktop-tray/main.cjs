/**
 * 托盘主进程文件。
 *
 * 功能：创建 Windows 系统托盘图标，管理 bridge 子进程的生命周期，
 * 采集 bridge 的 stdout/stderr 与结构化日志，并把日志实时推送给
 * 精简的日志查看窗口。
 */

const { app, BrowserWindow, Tray, Menu, ipcMain, shell, nativeImage, dialog } = require('electron');
const { spawn, execFile } = require('node:child_process');
const { existsSync } = require('node:fs');
const { mkdir, open, readdir, readFile, stat } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const APP_NAME = 'Lark Channel Bridge';

/** 日志序列号，用于为每一条日志生成稳定的本地展示 id。 */
let logSequence = 0;

/** 主日志窗口；窗口关闭时置空。 */
let mainWindow = null;

/** Windows 系统托盘对象；只在 app ready 后创建。 */
let tray = null;

/** 当前托管中的 bridge 子进程；未运行时为 null。 */
let bridgeProcess = null;

/** 正在启动 bridge，避免重复点击造成多个子进程。 */
let bridgeStarting = false;

/** 正在停止 bridge，避免停止过程中再次启动。 */
let bridgeStopping = false;

/** 渲染进程是否已加载完成，决定日志是直接推送还是先进入缓冲。 */
let rendererReady = false;

/** 渲染进程尚未就绪时临时保存的日志。 */
let pendingLogs = [];

/** 控制台地址；从 bridge 输出或 ui.json 中读取。 */
let consoleUrl = null;

/** bridge 的配置根目录，默认与 CLI 使用相同的 ~/.lark-channel。 */
let bridgeRootDir = process.env.LARK_CHANNEL_HOME || path.join(os.homedir(), '.lark-channel');

/** 控制台宿主日志目录，`run --web-ui` 会把结构化日志写到这里。 */
let logsDir = path.join(bridgeRootDir, 'logs');

// 单实例保护：重复启动时聚焦已有窗口而不是再开一个托盘进程。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showWindow();
  });

  app.whenReady().then(() => {
    initTrayApp();
  });

  app.on('window-all-closed', () => {
    // 托盘应用在 Windows 上保持常驻，窗口隐藏不等于退出。
  });
}

/**
 * 初始化托盘应用：创建窗口、托盘、IPC 通道，然后启动 bridge。
 */
async function initTrayApp() {
  createWindow();
  createTray();
  registerIpcHandlers();
  await mkdir(logsDir, { recursive: true }).catch(() => {});
  await loadLogHistory();
  // 如果已有 supervisor 在运行，启动时就能拿到网页端地址，按钮无需等到日志输出。
  await readConsoleUrl();
  flushPendingLogs();
  updateState();

  // 启动后自动拉起 bridge；如果已经存在其他 supervisor，bridge 会自行退出。
  setTimeout(() => {
    void startBridge();
  }, 800);
}

/**
 * 创建日志查看窗口。
 *
 * 窗口使用无边框、不在任务栏显示的配置，只通过托盘图标控制显隐。
 */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1040,
    height: 720,
    minWidth: 760,
    minHeight: 520,
    show: false,
    frame: false,
    skipTaskbar: true,
    backgroundColor: '#0b0f14',
    title: APP_NAME,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'build', 'renderer', 'index.html'));

  mainWindow.on('ready-to-show', () => {
    rendererReady = true;
    flushPendingLogs();
    updateState();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    rendererReady = false;
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

/**
 * 创建系统托盘图标与右键菜单。
 */
function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'icon.ico');
  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip(APP_NAME);
  tray.on('click', toggleWindow);
  tray.on('double-click', toggleWindow);
  updateTrayMenu();
}

/**
 * 注册渲染进程可调用的 IPC 通道。
 */
function registerIpcHandlers() {
  ipcMain.handle('bridge:start', () => startBridge());
  ipcMain.handle('bridge:stop', () => stopBridge());
  ipcMain.handle('logs:open', () => openLogsDir());
  ipcMain.handle('console:open', () => openConsole());
  ipcMain.handle('init:open', () => openInitialization());
  ipcMain.handle('logs:clear', () => clearLogs());
  ipcMain.handle('window:hide', () => {
    if (mainWindow) mainWindow.hide();
  });
  ipcMain.handle('state:get', () => getState());
  ipcMain.handle('autostart:set', (_event, enabled) => {
    const next = setAutoLaunch(Boolean(enabled));
    updateState();
    return next;
  });
}

/**
 * 显示并聚焦日志窗口。
 */
function showWindow() {
  if (!mainWindow) return;
  mainWindow.show();
  mainWindow.focus();
}

/**
 * 根据当前窗口可见状态切换显示/隐藏。
 */
function toggleWindow() {
  if (!mainWindow) return;
  if (mainWindow.isVisible()) {
    mainWindow.hide();
  } else {
    showWindow();
  }
}

/**
 * 获取注册开机自启使用的可执行文件路径。
 *
 * portable 单文件运行时实际进程解压在临时目录，注册该临时路径重启后会失效，
 * 因此优先使用 electron-builder 注入的 PORTABLE_EXECUTABLE_FILE（用户双击的真实 exe）。
 *
 * @returns {string} 注册开机自启使用的可执行文件绝对路径。
 */
function getAutoLaunchExecutable() {
  return process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
}

/**
 * 读取当前开机自启状态。
 *
 * 开发模式下注册 Electron 可执行文件并附带 main.cjs 参数，保证开发调试可用。
 *
 * @returns {boolean} true 表示已注册开机自启。
 */
function getAutoLaunch() {
  const settings = app.getLoginItemSettings({
    path: getAutoLaunchExecutable(),
    args: app.isPackaged ? [] : [path.join(__dirname, 'main.cjs')],
  });
  return settings.openAtLogin;
}

/**
 * 设置或取消开机自启。
 *
 * @param {boolean} enabled true 表示注册开机自启，false 表示取消。
 * @returns {boolean} 设置生效后的开机自启状态。
 */
function setAutoLaunch(enabled) {
  const options = {
    openAtLogin: enabled,
    path: getAutoLaunchExecutable(),
  };
  if (!app.isPackaged) {
    options.args = [path.join(__dirname, 'main.cjs')];
  }
  app.setLoginItemSettings(options);
  return getAutoLaunch();
}

/**
 * 获取当前 bridge 运行状态快照。
 *
 * @returns {object} 包含运行状态、控制台地址、日志目录和版本号。
 */
function getState() {
  return {
    running: isBridgeRunning() || bridgeStarting,
    consoleUrl,
    logsDir,
    version: app.getVersion(),
    autostart: getAutoLaunch(),
  };
}

/**
 * 判断当前是否持有可用的 bridge 子进程。
 *
 * @returns {boolean} true 表示 bridge 正在运行。
 */
function isBridgeRunning() {
  return Boolean(bridgeProcess && bridgeProcess.exitCode === null);
}

/**
 * 启动 bridge 子进程。
 *
 * 通过 Electron 自带 Node 运行打好的单文件 CLI，避免打包后的 exe
 * 依赖用户机器上额外安装 Node.js。
 */
async function startBridge() {
  if (isBridgeRunning() || bridgeStarting || bridgeStopping) return;

  const bridgeCli = getBridgeCliPath();
  if (!existsSync(bridgeCli)) {
    appendLog({
      level: 'error',
      phase: 'bridge',
      event: '入口缺失',
      message: `未找到 bridge 入口文件：${bridgeCli}`,
    });
    updateState();
    return;
  }

  bridgeStarting = true;
  appendLog({
    level: 'system',
    phase: 'bridge',
    event: '启动',
    message: '正在启动 bridge...',
  });

  const child = spawn(process.execPath, [bridgeCli, 'run', '--web-ui'], {
    env: await createBridgeEnv(),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  bridgeProcess = child;
  attachStream(child.stdout, 'info');
  attachStream(child.stderr, 'error');

  child.on('error', (err) => {
    if (bridgeProcess !== child) return;
    bridgeProcess = null;
    bridgeStarting = false;
    appendLog({
      level: 'error',
      phase: 'bridge',
      event: '启动失败',
      message: err.message,
    });
    updateState();
  });

  child.on('exit', (code, signal) => {
    if (bridgeProcess !== child) return;
    bridgeProcess = null;
    bridgeStarting = false;
    bridgeStopping = false;
    // 控制台地址绑定在本次进程上；退出后重新从 sidecar 读取，
    // 若另一台 supervisor 还活着则保留它的地址。
    consoleUrl = null;
    void readConsoleUrl().then(() => updateState());
    appendLog({
      level: 'system',
      phase: 'bridge',
      event: '退出',
      message: `bridge 已退出 code=${code} signal=${signal ?? '-'}`,
    });
    updateState();
  });

  bridgeStarting = false;
  updateState();
}

/**
 * 停止当前 bridge 子进程，并尽量结束其进程树。
 */
async function stopBridge() {
  if (!bridgeProcess || bridgeStopping) return;

  const proc = bridgeProcess;
  bridgeStopping = true;
  appendLog({
    level: 'system',
    phase: 'bridge',
    event: '停止',
    message: '正在停止 bridge...',
  });
  updateState();

  await killProcessTree(proc.pid);
  try {
    proc.kill();
  } catch {
    // 进程可能已经退出，忽略二次 kill 的错误。
  }

  if (bridgeProcess === proc) {
    bridgeProcess = null;
  }
  bridgeStopping = false;
  updateState();
}

/**
 * 结束指定 pid 的进程树。
 *
 * @param {number} pid 要结束的根进程 id。
 * @returns {Promise<boolean>} true 表示 taskkill 成功返回。
 */
function killProcessTree(pid) {
  if (!pid) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

/**
 * 监听子进程流，按行切分后交给日志处理器。
 *
 * @param {NodeJS.ReadableStream} stream 子进程 stdout 或 stderr。
 * @param {string} defaultLevel 无法从内容判断级别时使用的默认级别。
 */
function attachStream(stream, defaultLevel) {
  if (!stream) return;
  let buffer = '';

  stream.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) handleBridgeOutputLine(line, defaultLevel);
      newlineIndex = buffer.indexOf('\n');
    }
  });

  stream.on('end', () => {
    if (buffer.trim()) handleBridgeOutputLine(buffer.trim(), defaultLevel);
    buffer = '';
  });
}

/**
 * 处理 bridge 输出的一行文本。
 *
 * 优先按 JSONL 解析结构化日志，否则作为普通控制台输出展示。
 *
 * @param {string} line 单行输出。
 * @param {string} defaultLevel 默认日志级别。
 */
function handleBridgeOutputLine(line, defaultLevel) {
  if (/控制台：(\S+)/.test(line)) {
    const match = line.match(/控制台：(\S+)/);
    if (match?.[1]) {
      consoleUrl = match[1];
      updateState();
    }
  }

  let parsed = null;
  if (line.startsWith('{')) {
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = null;
    }
  }

  if (parsed && parsed.ts && parsed.level) {
    appendLog(formatStructuredEntry(parsed));
    return;
  }

  const level = detectPlainLevel(line, defaultLevel);
  appendLog({
    id: makeLogId(),
    ts: new Date().toISOString(),
    level,
    phase: 'stdout',
    event: '输出',
    message: line,
  });
}

/**
 * 根据输出前缀猜测普通文本日志级别。
 *
 * @param {string} line 日志文本。
 * @param {string} defaultLevel 流默认级别。
 * @returns {string} info、warn 或 error。
 */
function detectPlainLevel(line, defaultLevel) {
  if (/✗|Error|failed|失败|异常|错误/.test(line)) return 'error';
  if (/⚠|warn|警告/.test(line)) return 'warn';
  return defaultLevel;
}

/**
 * 把 JSONL 日志对象转换为渲染进程可展示的日志条目。
 *
 * @param {object} entry 原始结构化日志。
 * @returns {object} 包含展示时间、级别、事件摘要和详情的日志条目。
 */
function formatStructuredEntry(entry) {
  const fields = { ...entry };
  const phase = String(fields.phase ?? '');
  const event = String(fields.event ?? 'log');
  const level = ['info', 'warn', 'error'].includes(fields.level) ? fields.level : 'info';
  const ts = String(fields.ts ?? new Date().toISOString());

  delete fields.ts;
  delete fields.level;
  delete fields.phase;
  delete fields.event;
  delete fields.traceId;
  delete fields.chatId;
  delete fields.msgId;

  const details = [];
  const preferredKeys = [
    'err',
    'bot',
    'appId',
    'agent',
    'profile',
    'scope',
    'result',
    'durationMs',
    'url',
    'preview',
    'procId',
    'pid',
  ];
  for (const key of preferredKeys) {
    if (fields[key] !== undefined && fields[key] !== null) {
      details.push(`${key}=${String(fields[key])}`);
      delete fields[key];
    }
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'object') {
      try {
        details.push(`${key}=${JSON.stringify(value)}`);
      } catch {
        details.push(`${key}=[object]`);
      }
    } else {
      details.push(`${key}=${String(value)}`);
    }
  }

  const label = phase && event && phase !== event ? `${phase}.${event}` : event;
  return {
    id: makeLogId(),
    ts,
    level,
    phase,
    event: label,
    message: details.length > 0 ? `${label}  ${details.join('  ')}` : label,
  };
}

/**
 * 生成自增日志 id，保证同一毫秒内多条日志仍然有序可辨。
 *
 * @returns {string} 日志展示 id。
 */
function makeLogId() {
  logSequence += 1;
  return `${Date.now()}-${logSequence}`;
}

/**
 * 追加一条日志。
 *
 * 渲染进程就绪时直接推送；未就绪时写入缓冲，避免首屏丢失早期日志。
 *
 * @param {object} entry 日志条目。
 */
function appendLog(entry) {
  const normalized = {
    id: entry.id ?? makeLogId(),
    ts: entry.ts ?? new Date().toISOString(),
    level: entry.level ?? 'info',
    phase: entry.phase ?? '',
    event: entry.event ?? 'log',
    message: entry.message ?? '',
  };

  if (rendererReady && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('log:append', normalized);
  } else {
    pendingLogs.push(normalized);
    if (pendingLogs.length > 2000) pendingLogs = pendingLogs.slice(-2000);
  }

  updateTrayMenu();
}

/**
 * 把缓冲日志一次性推送给渲染进程。
 */
function flushPendingLogs() {
  if (!rendererReady || !mainWindow || mainWindow.isDestroyed()) return;
  for (const entry of pendingLogs) {
    mainWindow.webContents.send('log:append', entry);
  }
  pendingLogs = [];
}

/**
 * 读取已有 JSONL 日志作为窗口打开时的历史记录。
 */
async function loadLogHistory() {
  await mkdir(logsDir, { recursive: true }).catch(() => {});

  let names = [];
  try {
    names = (await readdir(logsDir))
      .filter((name) => /^bridge-.*\.jsonl$/.test(name))
      .sort()
      .slice(-10);
  } catch {
    names = [];
  }

  const entries = [];
  for (const name of names) {
    const filePath = path.join(logsDir, name);
    try {
      const text = await readTailText(filePath, 1024 * 1024);
      for (const line of text.split('\n')) {
        if (!line.trim() || !line.trim().startsWith('{')) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.ts && parsed.level) entries.push(formatStructuredEntry(parsed));
        } catch {
          // 单行损坏不影响历史日志读取。
        }
      }
    } catch {
      // 某个历史文件不可读时跳过，不影响实时日志。
    }
  }

  for (const entry of entries.slice(-1000)) appendLog(entry);
}

/**
 * 读取文件尾部文本，限制读取字节数。
 *
 * @param {string} filePath 文件路径。
 * @param {number} maxBytes 最多读取的尾部字节数。
 * @returns {Promise<string>} 文件尾部 UTF-8 文本。
 */
async function readTailText(filePath, maxBytes) {
  const file = await open(filePath, 'r');
  try {
    const info = await file.stat();
    const start = Math.max(0, info.size - maxBytes);
    const buffer = Buffer.alloc(info.size - start);
    if (buffer.length > 0) {
      await file.read(buffer, 0, buffer.length, start);
    }
    return buffer.toString('utf8');
  } finally {
    await file.close();
  }
}

/**
 * 打开日志目录。
 */
async function openLogsDir() {
  await mkdir(logsDir, { recursive: true }).catch(() => {});
  const error = await shell.openPath(logsDir);
  if (error) {
    appendLog({
      level: 'error',
      phase: 'logs',
      event: '打开目录失败',
      message: error,
    });
  }
}

/**
 * 打开本地控制台；控制台地址未就绪时写入一条警告日志。
 */
async function openConsole() {
  await readConsoleUrl();
  if (!consoleUrl) {
    appendLog({
      level: 'system',
      phase: 'console',
      event: '启动网页端',
      message: '正在启动 bridge 以打开网页端...',
    });
    await startBridge();
    await waitForConsoleUrl(15_000);
  }
  if (!consoleUrl) {
    appendLog({
      level: 'warn',
      phase: 'console',
      event: '网页端未就绪',
      message: 'bridge 启动失败或尚未输出控制台地址，请查看日志。',
    });
    await dialog.showMessageBox({
      type: 'warning',
      title: '网页端未就绪',
      message: '无法打开本地网页控制台',
      detail:
        'bridge 还没有成功启动。请先完成初始化，或检查日志中的错误后重试。',
      buttons: ['打开日志目录', '知道了'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    }).then((choice) => {
      if (choice.response === 0) void openLogsDir();
    });
    return;
  }
  showConsoleInMainWindow(consoleUrl);
}

/**
 * 等待 bridge 写出控制台地址（ui.json）。
 *
 * @param {number} timeoutMs 最长等待毫秒数。
 * @returns {Promise<string|null>} 可用地址；超时或进程提前退出时返回 null。
 */
async function waitForConsoleUrl(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await readConsoleUrl();
    if (consoleUrl) return consoleUrl;
    if (!isBridgeRunning() && !bridgeStarting) return null;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return consoleUrl;
}

/**
 * 把网页端地址推给主窗口，在「日志 / 网页端」视图里内嵌显示。
 *
 * @param {string} url 带 token 的本地控制台地址。
 */
function showConsoleInMainWindow(url) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.show();
  mainWindow.focus();
  const send = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('console:url', url);
    }
  };
  if (rendererReady) send();
  else mainWindow.webContents.once('did-finish-load', send);
}

/**
 * 判断进程是否仍然存活，用于过滤崩溃后残留的 ui.json。
 *
 * @param {number} pid 进程号。
 * @returns {boolean} true 表示进程存在。
 */
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 从 ui.json 读取控制台地址。
 */
async function readConsoleUrl() {
  let parsed;
  try {
    const uiFile = path.join(bridgeRootDir, 'ui.json');
    parsed = JSON.parse(await readFile(uiFile, 'utf8'));
  } catch {
    // 没有 sidecar 时保留已有地址（可能来自 bridge stdout）。
    return;
  }
  if (!parsed.url || !parsed.token) return;
  // pid 已退出说明这是上次崩溃留下的旧地址，清掉避免打开失效页面。
  if (typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)) {
    consoleUrl = null;
    return;
  }
  consoleUrl = parsed.url;
}

/**
 * 把本机安装的 agent 路径注入 bridge 环境。
 *
 * Explorer 启动的托盘进程往往拿不到终端里额外注入的 PATH，
 * 例如 Codex 安装在 %LOCALAPPDATA%\OpenAI\Codex\bin 下时 bridge 会误判为未安装。
 *
 * @returns {Promise<Record<string, string>>} 合并了 agent 路径的环境变量。
 */
async function createBridgeEnv() {
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
  };
  const [codexPath, claudePath] = await Promise.all([
    findAgentBinary('codex'),
    findAgentBinary('claude'),
  ]);
  if (codexPath && !env.LARK_CHANNEL_CODEX_BIN) {
    env.LARK_CHANNEL_CODEX_BIN = codexPath;
  }
  if (claudePath && !env.LARK_CHANNEL_CLAUDE_BIN) {
    env.LARK_CHANNEL_CLAUDE_BIN = claudePath;
  }
  return env;
}

/**
 * 查找 agent 可执行文件：先查 PATH，再查常见安装目录。
 *
 * @param {'codex'|'claude'} kind agent 类型。
 * @returns {Promise<string|null>} 绝对路径；找不到时返回 null。
 */
async function findAgentBinary(kind) {
  const fromPath = await whereFirst(kind);
  if (fromPath) return fromPath;

  if (kind === 'codex') {
    const binRoot = path.join(process.env.LOCALAPPDATA || '', 'OpenAI', 'Codex', 'bin');
    try {
      const entries = await readdir(binRoot, { withFileTypes: true });
      const candidates = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const exePath = path.join(binRoot, entry.name, 'codex.exe');
        if (!existsSync(exePath)) continue;
        const info = await stat(exePath).catch(() => null);
        candidates.push({ exePath, mtime: info?.mtimeMs ?? 0 });
      }
      // 多个版本目录时使用最近安装的那一个。
      candidates.sort((a, b) => b.mtime - a.mtime);
      if (candidates[0]) return candidates[0].exePath;
      const direct = path.join(binRoot, 'codex.exe');
      if (existsSync(direct)) return direct;
    } catch {
      // 目录不存在时继续走 npm 全局目录检查。
    }
  }

  if (kind === 'claude') {
    const npmCmd = path.join(process.env.APPDATA || '', 'npm', 'claude.cmd');
    if (existsSync(npmCmd)) return npmCmd;
  }
  return null;
}

/**
 * 用 where.exe 查 PATH 中的可执行文件。
 *
 * @param {string} command 命令名。
 * @returns {Promise<string|null>} 第一个命中路径。
 */
async function whereFirst(command) {
  try {
    const result = await execFileAsync('where.exe', [command], { windowsHide: true });
    const first = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    return first || null;
  } catch {
    return null;
  }
}

/**
 * 清空当前日志缓冲并通知渲染进程清空列表。
 */
function clearLogs() {
  pendingLogs = [];
  if (rendererReady && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('logs:clear');
  }
}

/**
 * 打开初始化页面。
 *
 * 不再依赖外部终端：bridge 在没有配置时也会以「初始化模式」启动本地
 * 网页控制台，扫码和手动填写 App ID/App Secret 都在内嵌窗口里完成。
 */
async function openInitialization() {
  appendLog({
    level: 'system',
    phase: 'init',
    event: '初始化',
    message: '正在打开初始化页面...',
  });
  await openConsole();
}

/**
 * 获取打包后或开发环境下的 bridge CLI 路径。
 *
 * @returns {string} bridge 单文件入口绝对路径。
 */
function getBridgeCliPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'bridge', 'bridge-cli.cjs');
  }
  return path.join(__dirname, 'build', 'bridge-cli.cjs');
}

/**
 * 刷新托盘菜单、提示文字，并向渲染进程同步状态。
 */
function updateState() {
  updateTrayMenu();
  if (rendererReady && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('state:update', getState());
  }
}

/**
 * 根据 bridge 运行状态刷新托盘右键菜单。
 */
function updateTrayMenu() {
  if (!tray) return;

  const running = isBridgeRunning();
  const starting = bridgeStarting;
  const stopping = bridgeStopping;
  const menu = Menu.buildFromTemplate([
    {
      label: '打开日志窗口',
      click: toggleWindow,
    },
    { type: 'separator' },
    {
      label: running ? '停止 Bridge' : starting ? '正在启动...' : '启动 Bridge',
      enabled: !starting && !stopping,
      click: running ? () => void stopBridge() : () => void startBridge(),
    },
    {
      label: '打开日志目录',
      click: () => void openLogsDir(),
    },
    {
      label: '打开网页端',
      click: () => void openConsole(),
    },
    {
      label: '初始化（扫码 / 手动填写）',
      click: () => void openInitialization(),
    },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: getAutoLaunch(),
      click: (item) => {
        setAutoLaunch(item.checked);
        updateState();
      },
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => void shutdownApp(),
    },
  ]);

  tray.setContextMenu(menu);
  tray.setToolTip(running ? `${APP_NAME} · 运行中` : `${APP_NAME} · 已停止`);
}

/**
 * 退出前停止 bridge，避免托盘退出后残留后台进程。
 */
async function shutdownApp() {
  await stopBridge();
  app.quit();
}
