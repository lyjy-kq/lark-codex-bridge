/**
 * 托盘日志窗口的 Vite 构建配置。
 *
 * 功能：把 React 渲染层构建为相对路径资源，确保 Electron 用 file://
 * 加载本地 HTML 时图片与脚本路径仍然可用。
 */

import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** 渲染层源码根目录。 */
const rendererRoot = fileURLToPath(new URL('./renderer', import.meta.url));

/** 渲染层构建输出目录。 */
const rendererOutDir = fileURLToPath(new URL('./build/renderer', import.meta.url));

export default defineConfig({
  root: rendererRoot,
  base: './',
  plugins: [react()],
  build: {
    outDir: rendererOutDir,
    emptyOutDir: true,
    rollupOptions: {
      input: fileURLToPath(new URL('./renderer/index.html', import.meta.url)),
    },
  },
});
