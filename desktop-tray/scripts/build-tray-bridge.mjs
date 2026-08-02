/**
 * bridge CLI 单文件打包脚本。
 *
 * 功能：把项目构建后的 dist/cli.js 与它的全部依赖打成单个 CJS 文件，
 * 让托盘 exe 可以用 Electron 自带的 Node 直接运行，不依赖额外安装依赖。
 */

import { build } from 'esbuild';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

/** 项目根目录，用于读取 dist/cli.js。 */
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

/** 托盘构建输出目录。 */
const buildDir = fileURLToPath(new URL('../build', import.meta.url));

// 清理旧产物，避免残留旧版本 CLI 或渲染层文件。
await rm(buildDir, { recursive: true, force: true });
await mkdir(buildDir, { recursive: true });

await build({
  entryPoints: [join(projectRoot, 'dist', 'cli.js')],
  outfile: join(buildDir, 'bridge-cli.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  mainFields: ['module', 'main'],
  logLevel: 'info',
});
