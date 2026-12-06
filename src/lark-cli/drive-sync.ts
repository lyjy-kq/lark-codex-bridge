/**
 * 云盘保存：bridge 直接调用 lark-cli，把本地文件放进“我的空间”根目录下
 * 与项目同名的文件夹。
 *
 * 这条链路完全不经过 agent/Codex：
 *   - 文件夹不存在就 `drive +create-folder`；
 *   - 文件不存在就 `drive +upload --folder-token`；
 *   - 文件已存在就 `drive +upload --file-token` 原地覆盖，保留原链接。
 */

import { basename } from 'node:path';
import { buildLarkChannelEnv } from '../agent/lark-channel-env';
import { resolveAppPaths } from '../config/app-paths';
import { mergeProcessEnv, spawnProcess } from '../platform/spawn';

/** 云盘保存失败时可以直接展示给用户的错误。 */
export class DriveSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveSyncError';
  }
}

/** 执行一次云盘保存需要的 profile 与文件信息。 */
export interface DriveSaveInput {
  profile: string;
  /** LARK_CHANNEL_HOME，也就是配置文件的父目录。 */
  rootDir: string;
  /** 当前 profile 的配置文件路径。 */
  configPath: string;
  /** 项目名；非项目会话由调用方回退到 cwd 文件夹名。 */
  projectName: string;
  /** 本地绝对路径。 */
  localPath: string;
  /** 上传后的文件名；省略时使用本地 basename。 */
  fileName?: string;
}

/** 云盘保存结果。 */
export interface DriveSaveResult {
  folderName: string;
  fileName: string;
  folderToken: string;
  fileToken?: string;
  url?: string;
  /** true 表示命中同名文件并原地覆盖。 */
  updated: boolean;
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** 云盘里的一项资源；只保留当前流程用得到的字段。 */
interface DriveItem {
  name: string;
  type: string;
  token: string;
  url?: string;
}

interface FolderPage {
  files: DriveItem[];
  hasMore: boolean;
  nextPageToken?: string;
}

/** 上传大文件可能超过一分钟，留足超时时间。 */
const DRIVE_COMMAND_TIMEOUT_MS = 180_000;

/** 云盘列目录每页数量。 */
const DRIVE_PAGE_SIZE = 200;

/** 同一项目/文件夹的并发上传串行化，避免同时创建两个同名文件夹。 */
const projectLocks = new Map<string, Promise<unknown>>();

/**
 * 把本地文件保存到用户云盘。
 *
 * @param input profile、项目名和本地文件路径。
 * @returns 云盘位置和可点击链接。
 */
export async function saveFileToFeishuDrive(
  input: DriveSaveInput,
): Promise<DriveSaveResult> {
  const folderName = sanitizeDriveName(input.projectName || 'workspace');
  const fileName = sanitizeDriveName(
    input.fileName?.trim() || basename(input.localPath),
  );

  return withProjectLock(`${input.profile}:${folderName}`, async () => {
    // 先找项目同名文件夹；根目录没有就创建。根目录列表不支持分页，
    // 但 listAllFolderItems 仍按统一逻辑处理 has_more。
    const rootItems = await listAllFolderItems(input, '');
    const existingFolder =
      rootItems.find(
        (item) => item.type === 'folder' && item.name === folderName,
      ) ??
      rootItems.find(
        (item) =>
          item.type === 'folder' &&
          item.name.toLowerCase() === folderName.toLowerCase(),
      );
    if (
      !existingFolder &&
      rootItems.some(
        (item) =>
          item.type !== 'folder' &&
          item.name.toLowerCase() === folderName.toLowerCase(),
      )
    ) {
      throw new DriveSyncError(
        `云盘根目录已有同名文件「${folderName}」，无法创建项目文件夹。请先在飞书云盘里改名。`,
      );
    }
    const folderToken =
      existingFolder?.token ?? (await createFolder(input, folderName));

    const folderItems = await listAllFolderItems(input, folderToken);
    const sameName = folderItems.filter((item) => item.name === fileName);
    const existingFile = sameName.find((item) => item.type === 'file');
    if (!existingFile && sameName.length > 0) {
      // 不把在线文档当普通文件覆盖；这种情况需要用户自己决定怎么处理。
      throw new DriveSyncError(
        `云盘项目文件夹里已有同名资源（${sameName[0]?.type ?? '未知类型'}），为避免破坏在线文档，已停止覆盖。`,
      );
    }

    const uploaded = await uploadFile(input, {
      folderToken,
      fileName,
      fileToken: existingFile?.token,
    });

    // lark-cli 通常会直接返回 url；个别版本只返回 token，这时再列一次
    // 文件夹把链接补回来。
    let url = uploaded.url;
    if (!url) {
      const refreshed = await listAllFolderItems(input, folderToken);
      const matched =
        refreshed.find((item) => uploaded.token && item.token === uploaded.token) ??
        refreshed.find(
          (item) => item.name === fileName && item.type === 'file',
        );
      url = matched?.url;
    }

    return {
      folderName,
      fileName,
      folderToken,
      fileToken: uploaded.token,
      ...(url ? { url } : {}),
      updated: Boolean(existingFile),
    };
  });
}

/** 读取文件夹的全部条目；普通文件夹需要按 page_token 翻页。 */
async function listAllFolderItems(
  input: DriveSaveInput,
  folderToken: string,
): Promise<DriveItem[]> {
  const collected: DriveItem[] = [];
  let pageToken: string | undefined;

  // 防御性上限：避免异常服务端一直返回 has_more 导致死循环。
  for (let page = 0; page < 20; page++) {
    const current = await listFolderPage(input, folderToken, pageToken);
    collected.push(...current.files);
    if (!current.hasMore || !current.nextPageToken) break;
    pageToken = current.nextPageToken;
  }

  return collected;
}

/** 读取文件夹的一页。 */
async function listFolderPage(
  input: DriveSaveInput,
  folderToken: string,
  pageToken?: string,
): Promise<FolderPage> {
  const params: Record<string, unknown> = {
    folder_token: folderToken,
    page_size: DRIVE_PAGE_SIZE,
  };
  if (pageToken) params.page_token = pageToken;

  const data = await runDriveCommand(input, [
    'drive',
    'files',
    'list',
    '--params',
    JSON.stringify(params),
    '--format',
    'json',
    '--as',
    'user',
  ]);
  const payload = unwrapRecord(data);
  const rawFiles = Array.isArray(payload.files) ? payload.files : [];

  return {
    files: rawFiles
      .map((raw) => normalizeDriveItem(raw))
      .filter((item): item is DriveItem => Boolean(item)),
    hasMore: payload.has_more === true,
    nextPageToken:
      typeof payload.next_page_token === 'string'
        ? payload.next_page_token
        : undefined,
  };
}

/** 在用户云盘根目录创建项目文件夹。 */
async function createFolder(
  input: DriveSaveInput,
  folderName: string,
): Promise<string> {
  const data = await runDriveCommand(input, [
    'drive',
    '+create-folder',
    '--name',
    folderName,
    '--format',
    'json',
    '--as',
    'user',
  ]);
  const token = pickString(data, ['folder_token', 'token']);
  if (!token) {
    throw new DriveSyncError('云盘文件夹创建成功，但 lark-cli 没有返回 folder_token。');
  }
  return token;
}

/** 上传文件；传 fileToken 时是原地覆盖。 */
async function uploadFile(
  input: DriveSaveInput,
  options: {
    folderToken: string;
    fileName: string;
    fileToken?: string;
  },
): Promise<{ token?: string; url?: string }> {
  const args = [
    'drive',
    '+upload',
    '--file',
    input.localPath,
    ...(options.fileToken
      ? ['--file-token', options.fileToken]
      : [
          '--folder-token',
          options.folderToken,
          '--name',
          options.fileName,
        ]),
    '--format',
    'json',
    '--as',
    'user',
  ];
  const data = await runDriveCommand(input, args);
  return {
    token: pickString(data, ['file_token', 'token']),
    url: pickString(data, ['url', 'file_url']),
  };
}

/** 执行 lark-cli 云盘命令并解析 JSON 信封。 */
async function runDriveCommand(
  input: DriveSaveInput,
  args: string[],
): Promise<Record<string, unknown>> {
  const result = await runLarkCli(input, args, DRIVE_COMMAND_TIMEOUT_MS);
  if (result.timedOut) {
    throw new DriveSyncError('lark-cli 执行超时，请稍后重试。');
  }
  if (result.code === null) {
    throw new DriveSyncError(
      '无法启动 lark-cli。请先安装 `@larksuite/cli`，并确认 bridge 运行环境的 PATH 能看到它。',
    );
  }
  if (result.code !== 0) {
    const detail =
      extractCliError(result.stderr) ||
      extractCliError(result.stdout) ||
      result.stderr.trim() ||
      result.stdout.trim() ||
      `退出码 ${result.code}`;
    throw new DriveSyncError(formatCliError(detail));
  }

  const parsed = parseJson(result.stdout);
  if (!isRecord(parsed)) {
    throw new DriveSyncError('lark-cli 返回的内容不是可解析的 JSON。');
  }
  if (parsed.ok === false) {
    const error = isRecord(parsed.error)
      ? parsed.error
      : typeof parsed.error === 'string'
        ? { message: parsed.error }
        : {};
    const message = [
      typeof error.message === 'string' ? error.message : undefined,
      typeof error.hint === 'string' ? error.hint : undefined,
    ]
      .filter(Boolean)
      .join('；');
    throw new DriveSyncError(formatCliError(message || 'lark-cli 返回错误。'));
  }

  return unwrapRecord(parsed);
}

/** 启动 lark-cli，捕获 stdout/stderr 和超时。 */
function runLarkCli(
  input: DriveSaveInput,
  args: string[],
  timeoutMs: number,
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (result: ExecResult): void => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };

    const env = larkCliEnv(input);
    const child = spawnProcess('lark-cli', args, {
      env: mergeProcessEnv(process.env, env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    // 某些 Windows 子进程不一定响应 SIGTERM；再兜底一次，避免卡片回调
    // 永远停在“上传中”。
    const forceTimer = setTimeout(() => {
      finish({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs + 5_000);

    child.once('error', (err) => {
      clearTimeout(timer);
      clearTimeout(forceTimer);
      finish({
        code: null,
        stdout,
        stderr: stderr || String(err),
        timedOut,
      });
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      clearTimeout(forceTimer);
      finish({ code, stdout, stderr, timedOut });
    });
  });
}

/** 构造当前 profile 的 lark-cli 私有环境；与 user-im 的调用方式保持一致。 */
function larkCliEnv(input: DriveSaveInput): NodeJS.ProcessEnv {
  const appPaths = resolveAppPaths({
    rootDir: input.rootDir,
    profile: input.profile,
  });
  return buildLarkChannelEnv({
    profile: appPaths.profile,
    rootDir: appPaths.rootDir,
    configPath: input.configPath,
    larkCliConfigDir: appPaths.larkCliConfigDir,
    larkCliSourceConfigFile: appPaths.larkCliSourceConfigFile,
  });
}

/** 把 Drive 列表返回项规范化；缺字段的条目直接丢弃。 */
function normalizeDriveItem(raw: unknown): DriveItem | undefined {
  if (!isRecord(raw)) return undefined;
  const name = typeof raw.name === 'string' ? raw.name : '';
  const token = pickString(raw, ['token', 'file_token']);
  if (!name || !token) return undefined;
  return {
    name,
    type: typeof raw.type === 'string' ? raw.type.toLowerCase() : 'file',
    token,
    ...(typeof raw.url === 'string' && raw.url ? { url: raw.url } : {}),
  };
}

/** 把 lark-cli 的 `{ data: {...} }` 信封拆开；也兼容 data 再嵌一层。 */
function unwrapRecord(value: Record<string, unknown>): Record<string, unknown> {
  const data = value.data;
  if (isRecord(data)) return unwrapRecord(data);
  return value;
}

/** 从对象里递归找第一个非空字符串字段。 */
function pickString(
  value: unknown,
  keys: string[],
  depth = 0,
): string | undefined {
  if (depth > 4 || !isRecord(value)) return undefined;
  for (const key of keys) {
    const field = value[key];
    if (typeof field === 'string' && field.trim()) return field;
  }
  for (const nested of Object.values(value)) {
    const found = pickString(nested, keys, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** 解析 stdout 里的 JSON；允许前面有提示行。 */
function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.search(/[[{]/);
    if (start < 0) return undefined;
    try {
      return JSON.parse(trimmed.slice(start));
    } catch {
      return undefined;
    }
  }
}

/** 从错误输出里提取可读错误信息。 */
function extractCliError(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const parsed = parseJson(trimmed);
  if (isRecord(parsed) && isRecord(parsed.error)) {
    const error = parsed.error;
    const message = [
      typeof error.message === 'string' ? error.message : undefined,
      typeof error.hint === 'string' ? error.hint : undefined,
    ]
      .filter(Boolean)
      .join('；');
    if (message) return message;
  }
  return trimmed.slice(-800);
}

/** 把 lark-cli 的英文错误翻译成用户能行动的中文提示。 */
function formatCliError(message: string): string {
  const text = message.trim();
  if (/ENOENT|not found.*lark-cli|executable.*not found/i.test(text)) {
    return '未找到 lark-cli。请先安装 `@larksuite/cli`，并确认 bridge 的运行环境能看到它。';
  }
  if (
    /not logged in|login required|auth.*required|missing.*scope|scope.*missing|user.*(not found|unavailable)|identity.*(missing|unavailable)/i.test(
      text,
    ) ||
    /未登录|缺少授权|缺少.*scope|身份.*不可用/i.test(text)
  ) {
    return '当前 profile 没有可用的用户身份或云盘权限。请管理员在 `/config` 切到「允许用户身份」，并完成 lark-cli 云盘授权。';
  }
  if (/permission denied|forbidden|no permission|没有权限/i.test(text)) {
    return '当前用户没有写入该云盘文件夹的权限。';
  }
  return text.slice(0, 500) || '云盘操作失败。';
}

/** 云盘名称清洗：去掉路径分隔符和控制字符，按 UTF-8 字节截断。 */
function sanitizeDriveName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const safe = cleaned === '.' || cleaned === '..' ? '_' : cleaned;
  return truncateUtf8(safe || 'workspace', 200);
}

/** 按 UTF-8 字节数截断，避免中文项目名超过飞书 256 字节限制。 */
function truncateUtf8(value: string, maxBytes: number): string {
  let output = '';
  for (const char of value) {
    if (Buffer.byteLength(output + char, 'utf8') > maxBytes) break;
    output += char;
  }
  return output || 'workspace';
}

/** 同一个项目名的上传串行执行，避免并发创建重复文件夹。 */
async function withProjectLock<T>(
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = projectLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(run);
  projectLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (projectLocks.get(key) === next) projectLocks.delete(key);
  }
}

/** 类型守卫。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
