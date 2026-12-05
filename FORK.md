# 二开维护说明

本仓库基于 [zarazhangrui/feishu-claude-code-bridge](https://github.com/zarazhangrui/feishu-claude-code-bridge) 二次开发。

## 分支与远程

| 远程 | 地址 | 用途 |
| --- | --- | --- |
| `upstream` | `zarazhangrui/feishu-claude-code-bridge` | 官方仓库，只读 |
| `origin` | `lyjy-kq/lark-codex-bridge` | 自己的 fork，保存二开成果 |

| 分支 | 用途 |
| --- | --- |
| `main` | 官方镜像，只做 fast-forward，不直接提交 |
| `custom` | 二开主分支，日常开发、打包、发版都在这里 |

## 同步官方更新

```powershell
git fetch upstream
git switch main
git merge --ff-only upstream/main
git push origin main

git switch custom
git merge main
# 解决冲突后
git add -A
git commit
git push origin custom
```

`pnpm-lock.yaml` 冲突不要手工合并：先解决 `package.json`，再运行 `pnpm install --lockfile-only` 重新生成锁文件。

## 新功能约定

- 优先新增目录或文件（如 `src/xxx/`、`desktop-tray/`），减少改动官方核心文件。
- 必须改官方文件时保持最小接入点，不要顺带格式化。
- 自定义提交按功能拆小，避免一个提交横跨大量文件。
- 已开启 `git rerere`，重复冲突会自动复用上次的解法。

## 发布

```powershell
git switch custom
git tag -a v0.7.1-custom.1 -m "custom build"
git push origin v0.7.1-custom.1
```

## 当前二开内容

- `desktop-tray/`：桌面托盘、开机自启和 Windows 打包。
- `src/agent/codex/app-server*`、`src/agent/codex/command-client.ts`：Codex app-server 接入。
- `src/project/`：项目与角色能力。
- `src/bot/`、`src/session/`：队列、去重、会话恢复等增强。
- 配置项扩展与 Web 控制台。
- 构建、验证脚本和中文文档。
