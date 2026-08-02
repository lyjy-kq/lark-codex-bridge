/**
 * React 渲染入口。
 *
 * 功能：挂载日志查看应用并引入全局样式。
 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

// 挂载 React 根节点；root 元素由 index.html 提供。
const rootElement = document.getElementById('root');
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
