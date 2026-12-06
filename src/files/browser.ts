/**
 * 工作区文件浏览的只读后端。
 *
 * 这里刻意不依赖飞书或 agent：所有路径都先 realpath，再校验必须落在当前
 * 工作目录内，因此 `../`、绝对路径和指向目录外的符号链接都会被拒绝。
 * 文件内容按字符分页，目录按条目分页，方便直接塞进一张飞书卡片。
 */

import { open, readdir, realpath, stat } from 'node:fs/promises';
import {
  basename,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path';

/** 文件浏览错误分类，命令层据此决定是提示还是回退到搜索。 */
export type FileBrowserErrorCode =
  | 'not-found'
  | 'outside-root'
  | 'not-directory'
  | 'not-file'
  | 'io';

/** 带用户可读信息的文件浏览错误。 */
export class FileBrowserError extends Error {
  constructor(
    public readonly code: FileBrowserErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'FileBrowserError';
  }
}

export type BrowserEntryKind = 'directory' | 'file';

/** 已解析并确认位于工作区内的路径。 */
export interface ResolvedBrowserPath {
  absPath: string;
  /** 工作区相对路径；根目录为空字符串。 */
  relPath: string;
  kind: BrowserEntryKind;
  size: number;
  mtimeMs: number;
}

/** 目录列表里的一项。 */
export interface BrowserDirectoryEntry {
  name: string;
  /** 相对工作区根目录的路径，始终使用 `/`。 */
  relPath: string;
  kind: BrowserEntryKind;
  /** 符号链接可能指向目录外，点击时会再次 realpath 校验。 */
  symlink: boolean;
}

/** 目录分页结果。 */
export interface BrowserDirectoryPage {
  relPath: string;
  entries: BrowserDirectoryEntry[];
  page: number;
  totalPages: number;
  totalEntries: number;
  /** 被默认隐藏的重型目录数量（.git / node_modules）。 */
  hiddenCount: number;
}

/** 文本文件预览结果。 */
export interface BrowserFilePreview {
  relPath: string;
  absPath: string;
  size: number;
  mtimeMs: number;
  binary: boolean;
  language: string;
  content: string;
  page: number;
  totalPages: number;
  totalChars: number;
  lineCount: number;
  /** 文件超过预览上限，只展示了前面一部分。 */
  truncated: boolean;
}

/** 文件名/路径搜索命中。 */
export interface BrowserSearchResult {
  results: string[];
  /** 索引达到文件数量上限，结果可能不完整。 */
  indexTruncated: boolean;
}

/** 默认目录每页条目数，适配手机窄屏。 */
const DIRECTORY_PAGE_SIZE = 20;

/** 单个卡片页最多展示的字符数，避免超过飞书卡片元素大小限制。 */
const PREVIEW_PAGE_CHARS = 5_000;

/** 最多读取的预览字节数；更大的文件只展示前 400 KB。 */
const MAX_PREVIEW_BYTES = 400_000;

/** 搜索索引最多收集的文件数，防止超大仓库拖死 bridge。 */
const SEARCH_INDEX_LIMIT = 4_000;

/** 搜索索引最大递归深度。 */
const SEARCH_MAX_DEPTH = 12;

/** 搜索索引缓存有效期。 */
const SEARCH_CACHE_TTL_MS = 60_000;

/** 默认隐藏的目录：体积大且几乎不需要在手机上翻。 */
const HIDDEN_DIRS = new Set(['.git', 'node_modules']);

/** 常见二进制扩展名；即使没有 NUL 字节也按二进制处理。 */
const BINARY_EXTENSIONS = new Set([
  '.7z',
  '.avi',
  '.bin',
  '.class',
  '.db',
  '.dll',
  '.dylib',
  '.docx',
  '.exe',
  '.gif',
  '.gz',
  '.ico',
  '.jar',
  '.jpeg',
  '.jpg',
  '.mov',
  '.mp3',
  '.mp4',
  '.otf',
  '.pdf',
  '.png',
  '.pptx',
  '.rar',
  '.so',
  '.sqlite',
  '.tar',
  '.ttf',
  '.wav',
  '.wasm',
  '.webp',
  '.woff',
  '.woff2',
  '.xls',
  '.xlsx',
  '.zip',
]);

/** 扩展名到飞书 markdown 代码块语言的映射。 */
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  '.bash': 'bash',
  '.c': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.css': 'css',
  '.csv': 'csv',
  '.go': 'go',
  '.h': 'c',
  '.hpp': 'cpp',
  '.htm': 'html',
  '.html': 'html',
  '.ini': 'ini',
  '.java': 'java',
  '.js': 'javascript',
  '.json': 'json',
  '.jsx': 'jsx',
  '.kt': 'kotlin',
  '.less': 'less',
  '.lua': 'lua',
  '.md': 'markdown',
  '.mjs': 'javascript',
  '.php': 'php',
  '.ps1': 'powershell',
  '.py': 'python',
  '.rb': 'ruby',
  '.rs': 'rust',
  '.scss': 'scss',
  '.sh': 'bash',
  '.sql': 'sql',
  '.swift': 'swift',
  '.toml': 'toml',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.txt': 'text',
  '.vue': 'vue',
  '.xml': 'xml',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.zsh': 'bash',
};

/** 缓存搜索结果，避免每次输入都重新遍历目录。 */
const searchCache = new Map<
  string,
  { at: number; files: string[]; truncated: boolean }
>();

/**
 * 把用户输入规范化为工作区相对路径。
 *
 * 绝对路径直接拒绝，避免把 `/etc` 或 `C:\Windows` 误当成工作区里的目录。
 * `..` 不在这里拒绝，后续 realpath 校验会阻止逃逸。
 */
function normalizeRelativeInput(rel: string): string {
  const raw = rel.trim().replace(/\\/g, '/');
  if (!raw) return '';
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) {
    throw new FileBrowserError('outside-root', '请输入当前工作目录内的相对路径。');
  }
  return raw
    .split('/')
    .filter((part) => part && part !== '.')
    .join('/');
}

/** 把系统分隔符统一成 `/`，卡片和按钮参数里始终使用同一套路径。 */
function toPosixPath(path: string): string {
  return path.split(sep).join('/');
}

/**
 * 解析一个相对路径，并确认它仍然位于工作区根目录内。
 *
 * @param root 工作区绝对路径。
 * @param rel 用户输入或卡片按钮携带的相对路径。
 * @returns realpath 后的目标信息。
 */
export async function resolveInsideWorkspace(
  root: string,
  rel: string,
): Promise<ResolvedBrowserPath> {
  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch {
    throw new FileBrowserError('not-found', `工作目录不存在：${root}`);
  }

  const relPath = normalizeRelativeInput(rel);
  const absPath = relPath ? resolve(rootReal, ...relPath.split('/')) : rootReal;

  let targetReal: string;
  try {
    targetReal = await realpath(absPath);
  } catch {
    throw new FileBrowserError('not-found', `路径不存在：${rel || '/'}`);
  }

  // 用 relative 判断父子关系，Windows 盘符和大小写都能正确处理。
  const relToRoot = relative(rootReal, targetReal);
  if (relToRoot.startsWith('..') || isAbsolute(relToRoot)) {
    throw new FileBrowserError('outside-root', '不能访问当前工作目录之外的文件。');
  }

  let info;
  try {
    info = await stat(targetReal);
  } catch {
    throw new FileBrowserError('not-found', `路径不可访问：${rel || '/'}`);
  }

  return {
    absPath: targetReal,
    relPath: toPosixPath(relToRoot),
    kind: info.isDirectory() ? 'directory' : 'file',
    size: info.size,
    mtimeMs: info.mtimeMs,
  };
}

/**
 * 读取目录的一页。目录排在文件前面，并按名称自然排序。
 */
export async function listDirectory(
  root: string,
  rel: string,
  page: number,
  pageSize = DIRECTORY_PAGE_SIZE,
): Promise<BrowserDirectoryPage> {
  const resolved = await resolveInsideWorkspace(root, rel);
  if (resolved.kind !== 'directory') {
    throw new FileBrowserError('not-directory', `不是目录：${resolved.relPath || '/'}`);
  }

  let dirents;
  try {
    dirents = await readdir(resolved.absPath, { withFileTypes: true });
  } catch {
    throw new FileBrowserError('io', `无法读取目录：${resolved.relPath || '/'}`);
  }

  let hiddenCount = 0;
  const entries: BrowserDirectoryEntry[] = [];
  for (const dirent of dirents) {
    // 只隐藏目录；同名的普通文件仍然展示。
    if (dirent.isDirectory() && HIDDEN_DIRS.has(dirent.name)) {
      hiddenCount++;
      continue;
    }
    entries.push({
      name: dirent.name,
      relPath: resolved.relPath
        ? `${resolved.relPath}/${dirent.name}`
        : dirent.name,
      kind: dirent.isDirectory() ? 'directory' : 'file',
      symlink: dirent.isSymbolicLink(),
    });
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-Hans-CN', {
      numeric: true,
      sensitivity: 'base',
    });
  });

  const totalEntries = entries.length;
  const totalPages = Math.max(1, Math.ceil(totalEntries / pageSize));
  const safePage = Math.min(Math.max(1, Math.floor(page)), totalPages);
  const start = (safePage - 1) * pageSize;

  return {
    relPath: resolved.relPath,
    entries: entries.slice(start, start + pageSize),
    page: safePage,
    totalPages,
    totalEntries,
    hiddenCount,
  };
}

/**
 * 读取文件预览的一页。
 *
 * 文本按字符切页，而不是按行，避免超长单行把整张卡片撑爆。二进制文件只
 * 返回元信息，由卡片提示用户保存到飞书云盘后再打开。
 */
export async function readFilePreview(
  root: string,
  rel: string,
  page: number,
  pageChars = PREVIEW_PAGE_CHARS,
): Promise<BrowserFilePreview> {
  const resolved = await resolveInsideWorkspace(root, rel);
  if (resolved.kind !== 'file') {
    throw new FileBrowserError('not-file', `不是文件：${resolved.relPath || '/'}`);
  }

  const bytesToRead = Math.min(resolved.size, MAX_PREVIEW_BYTES);
  let buffer: Buffer;
  try {
    const handle = await open(resolved.absPath, 'r');
    try {
      const allocated = Buffer.alloc(bytesToRead);
      const { bytesRead } = await handle.read(allocated, 0, bytesToRead, 0);
      buffer = allocated.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    throw new FileBrowserError('io', `无法读取文件：${resolved.relPath}`);
  }

  const extension = extname(resolved.relPath).toLowerCase();
  const binary =
    BINARY_EXTENSIONS.has(extension) || buffer.subarray(0, 8_192).includes(0);
  if (binary) {
    return {
      relPath: resolved.relPath,
      absPath: resolved.absPath,
      size: resolved.size,
      mtimeMs: resolved.mtimeMs,
      binary: true,
      language: 'text',
      content: '',
      page: 1,
      totalPages: 1,
      totalChars: 0,
      lineCount: 0,
      truncated: resolved.size > bytesToRead,
    };
  }

  // BOM 和 ANSI 颜色码在卡片里只会变成噪声，预览前先清理。
  const text = stripAnsi(buffer.toString('utf8').replace(/^\uFEFF/, ''));
  const chars = Array.from(text);
  const totalChars = chars.length;
  const totalPages = Math.max(1, Math.ceil(totalChars / pageChars));
  const safePage = Math.min(Math.max(1, Math.floor(page)), totalPages);
  const start = (safePage - 1) * pageChars;
  const content = chars.slice(start, start + pageChars).join('');

  return {
    relPath: resolved.relPath,
    absPath: resolved.absPath,
    size: resolved.size,
    mtimeMs: resolved.mtimeMs,
    binary: false,
    language: LANGUAGE_BY_EXTENSION[extension] ?? 'text',
    content,
    page: safePage,
    totalPages,
    totalChars,
    lineCount: text ? text.split(/\r?\n/).length : 0,
    truncated: resolved.size > bytesToRead,
  };
}

/**
 * 在工作区内按文件名或路径做模糊搜索。
 *
 * 只索引路径，不读文件内容；索引有 TTL 和文件数量上限，避免大仓库把
 * bridge 的 CPU 占满。
 */
export async function searchWorkspaceFiles(
  root: string,
  query: string,
  limit = 20,
): Promise<BrowserSearchResult> {
  const needle = query.trim().toLowerCase();
  if (!needle) return { results: [], indexTruncated: false };

  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch {
    throw new FileBrowserError('not-found', `工作目录不存在：${root}`);
  }

  const cached = searchCache.get(rootReal);
  let files: string[];
  let indexTruncated: boolean;
  if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL_MS) {
    files = cached.files;
    indexTruncated = cached.truncated;
  } else {
    const collected: string[] = [];
    await collectWorkspaceFiles(rootReal, rootReal, collected, 0);
    files = collected;
    indexTruncated = collected.length >= SEARCH_INDEX_LIMIT;
    searchCache.set(rootReal, {
      at: Date.now(),
      files,
      truncated: indexTruncated,
    });
    // 多工作区场景下只保留最近几个根目录，避免缓存无限增长。
    if (searchCache.size > 8) {
      const oldest = [...searchCache.entries()].sort(
        (a, b) => a[1].at - b[1].at,
      )[0];
      if (oldest) searchCache.delete(oldest[0]);
    }
  }

  const scored: Array<{ path: string; score: number }> = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    const name = basename(lower);
    let score: number | undefined;
    if (name === needle) score = 0;
    else if (name.startsWith(needle)) score = 1;
    else if (name.includes(needle)) score = 2;
    else if (lower.includes(needle)) score = 3;
    if (score !== undefined) scored.push({ path: file, score });
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.path.localeCompare(b.path);
  });

  return {
    results: scored.slice(0, limit).map((item) => item.path),
    indexTruncated,
  };
}

/** 递归收集文件路径；跳过重型目录和符号链接，防止循环。 */
async function collectWorkspaceFiles(
  root: string,
  dir: string,
  out: string[],
  depth: number,
): Promise<void> {
  if (out.length >= SEARCH_INDEX_LIMIT || depth > SEARCH_MAX_DEPTH) return;

  let dirents;
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const dirent of dirents) {
    if (out.length >= SEARCH_INDEX_LIMIT) return;
    if (dirent.isSymbolicLink()) continue;
    if (dirent.isDirectory() && HIDDEN_DIRS.has(dirent.name)) continue;

    const abs = resolve(dir, dirent.name);
    if (dirent.isDirectory()) {
      await collectWorkspaceFiles(root, abs, out, depth + 1);
    } else if (dirent.isFile()) {
      out.push(toPosixPath(relative(root, abs)));
    }
  }
}

/** 去掉终端 ANSI 颜色序列，卡片里只看正文。 */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

/** 人类可读的文件大小。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '?';
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
}
