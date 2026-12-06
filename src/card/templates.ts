/**
 * 本文件定义飞书交互卡片的通用模板与渲染辅助函数。
 *
 * 各类命令通过这里生成状态、帮助、工作目录和会话恢复卡片，统一维护
 * 卡片结构、按钮动作以及面向用户的中文说明。
 */

interface ButtonSpec {
  text: string;
  value: Record<string, unknown>;
  style?: 'primary' | 'danger' | 'default';
}

function button(spec: ButtonSpec): object {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: spec.text },
    type: spec.style ?? 'default',
    value: spec.value,
  };
}

function divMd(content: string): object {
  return { tag: 'div', text: { tag: 'lark_md', content } };
}

function actions(buttons: ButtonSpec[]): object {
  return { tag: 'action', actions: buttons.map(button) };
}

const HR: object = { tag: 'hr' };

function shell(title: string, elements: object[]): object {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: 'plain_text', content: title } },
    elements,
  };
}

export function workspacesCard(current: string | undefined, named: Record<string, string>): object {
  const entries = Object.entries(named);
  const elements: object[] = [];

  elements.push(divMd(`当前 cwd：\`${escapeCode(current ?? '(未设置)')}\``));

  if (entries.length === 0) {
    elements.push(HR);
    elements.push(divMd('暂无命名工作目录。'));
    elements.push(
      divMd('💡 发送 `/ws save <name>` 把当前 cwd 存为命名工作目录'),
    );
  } else {
    elements.push(HR);
    entries.forEach(([name, path], i) => {
      const marker = path === current ? '  ← 当前' : '';
      elements.push(divMd(`**${escapeMd(name)}** → \`${escapeCode(path)}\`${marker}`));
      elements.push(
        actions([
          { text: '切换到此处', value: { cmd: 'ws.use', name }, style: 'primary' },
          { text: '删除', value: { cmd: 'ws.remove', name }, style: 'danger' },
        ]),
      );
      if (i < entries.length - 1) elements.push(HR);
    });
  }

  return shell('📂 工作目录', elements);
}

export interface StatusInfo {
  profileName: string;
  cwd?: string;
  sessionId?: string;
  emptySessionText?: string;
  sessionStale: boolean;
  agentName: string;
  runtimeAccess: {
    label: string;
    value: string;
  };
  larkCliStatus?: 'app' | 'user-ready' | 'user-missing' | 'check-failed';
  activeRun: boolean;
  activeScopes?: string[];
  activeCommentScopes?: string[];
  queue?: { active: number; waiting: number; cap: number };
  ownerState: string;
  /** Session scope (= chatId or chatId:threadId in topic groups). */
  scope: string;
  /** Chat mode — used to label scope. */
  chatMode: 'p2p' | 'group' | 'topic';
}

export function statusCard(info: StatusInfo): object {
  const sessionLine = info.sessionId
    ? `\`${info.sessionId.slice(0, 8)}…\`${info.sessionStale ? ' ⚠️ 旧 cwd，下一条会新建' : ''}`
    : (info.emptySessionText ?? '(无)');
  // For topic groups, surface that the scope is per-topic so the user
  // knows /cd / /new only affect this topic.
  const scopeLine =
    info.chatMode === 'topic'
      ? `\`${escapeCode(info.scope)}\` _（话题独立 session）_`
      : `\`${escapeCode(info.scope)}\``;
  const cwdLine = info.cwd ? `\`${escapeCode(info.cwd)}\`` : '(未设置)';
  const queueLine = info.queue
    ? `${info.queue.active}/${info.queue.cap} active, ${info.queue.waiting} waiting`
    : 'unknown';
  const lines = [
    `🧭 **scope**: ${scopeLine}`,
    `🧩 **profile**: ${escapeMd(info.profileName)}`,
    `📁 **cwd**: ${cwdLine}`,
    `🔗 **session**: ${sessionLine}`,
    `🤖 **agent**: ${escapeMd(info.agentName)}`,
    `🛡 **${escapeMd(info.runtimeAccess.label)}**: ${escapeMd(info.runtimeAccess.value)}`,
    ...(info.larkCliStatus ? [`🔐 **lark-cli**: ${info.larkCliStatus}`] : []),
    `🏃 **active run**: ${info.activeRun ? 'yes' : 'no'}`,
    ...(info.activeScopes && info.activeScopes.length > 0
      ? [
          `🏃 **active scopes**: ${info.activeScopes.map((scope) => `\`${escapeCode(scope)}\``).join(', ')}`,
        ]
      : []),
    ...(info.activeCommentScopes && info.activeCommentScopes.length > 0
      ? [
          `📝 **comment runs**: ${info.activeCommentScopes.map((scope) => `\`${escapeCode(scope)}\``).join(', ')}`,
        ]
      : []),
    `🚦 **queue**: ${queueLine}`,
    `👤 **owner API**: ${escapeMd(info.ownerState)}`,
  ];
  return shell('📊 当前状态', [
    divMd(lines.join('\n')),
    HR,
    actions([
      { text: '🆕 新会话', value: { cmd: 'new' }, style: 'primary' },
      { text: '🔁 恢复会话', value: { cmd: 'resume' } },
      { text: '📂 工作目录', value: { cmd: 'ws.list' } },
      { text: '💡 帮助', value: { cmd: 'help' } },
    ]),
  ]);
}

export interface ResumeEntry {
  sessionId: string;
  displayId?: string;
  preview: string;
  relTime: string;
  lineCount?: number;
  detail?: string;
  current?: boolean;
}

export interface ResumeCardOptions {
  /** 是否跨目录展示 Codex 全部会话。 */
  allCwds?: boolean;
  /** 卡片底部的操作提示。 */
  hint?: string;
}

export function resumeCard(
  cwd: string,
  entries: ResumeEntry[],
  options: ResumeCardOptions = {},
): object {
  const elements: object[] = [];
  elements.push(
    divMd(
      options.allCwds
        ? '🌐 **全部 Codex 历史会话（跨目录）**'
        : `当前 cwd：\`${escapeCode(cwd)}\``,
    ),
  );

  if (entries.length === 0) {
    elements.push(HR);
    elements.push(divMd('此 cwd 下没有历史会话。'));
    if (options.hint) {
      elements.push(HR);
      elements.push(divMd(options.hint));
    }
    return shell('🔁 恢复历史会话', elements);
  }

  elements.push(HR);
  entries.forEach((e, i) => {
    const marker = e.current ? '  ← 当前' : '';
    const detail = e.detail ?? `${e.lineCount ?? 0} 条`;
    const displayId = e.displayId ?? e.sessionId;
    elements.push(
      divMd(
        `**${i + 1}.** ${escapeMd(e.preview)}${marker}\n\`${displayId.slice(0, 8)}…\` · ${e.relTime} · ${escapeMd(detail)}`,
      ),
    );
    elements.push(
      actions([
        {
          text: e.current ? '已是当前会话' : '▸ 恢复此会话',
          value: { cmd: 'resume.use', arg: e.sessionId },
          style: e.current ? 'default' : 'primary',
        },
      ]),
    );
    if (i < entries.length - 1) elements.push(HR);
  });

  if (options.hint) {
    elements.push(HR);
    elements.push(divMd(options.hint));
  }
  return shell('🔁 恢复历史会话', elements);
}

/** 生成帮助卡片，并按当前 agent 类型展示对应的原生命令。 */
export function helpCard(agentName = 'Agent', options: { codex?: boolean } = {}): object {
  const escapedAgentName = escapeMd(agentName);
  const codexCommands = options.codex
    ? [
        '',
        '**Codex 原生命令**',
        '- `/clear` — 清空当前会话，并让下一条任务创建新的 Codex thread',
        '- `/model` — 极简模型卡片；应用范围可选「仅当前会话 / 目录默认 / 全局默认 / 目录跟随全局」。目录默认优先于全局默认；也可用 `/model global ...`、`/model dir ...` 文本命令',
        '- `/goal` — 查看目标；`/goal <目标>` 设置；`/goal clear` 清除',
        '',
        '**项目与角色（管理员）**',
        '- `/project list` — 列出已登记项目',
        '- `/project add <名称> <绝对路径>` — 登记本地项目目录',
  '- `/project delete <名称> confirm` — 永久删除项目及目录内容',
        '- `/project open <名称> [绝对路径]` — 创建项目群并绑定项目',
        '- `/project bind <名称>` — 将当前群绑定到项目',
        '- `/project status` — 查看当前项目、目录、角色和 thread',
        '- `/project enable|disable <名称>` — 启用或停用项目',
        '- `/project write <名称> on|off` — 开关 implementer 写权限',
        '- `/project unbind` — 解除当前聊天的项目绑定',
        '- `/role planner|implementer|reviewer` — 切换当前项目角色和独立 thread',
      ]
    : [];
  return shell('💡 使用帮助', [
    divMd(
      [
        '**会话与工作目录**',
        '',
        '- `/new` 或 `/reset` — 清空当前聊天会话',
        '- `/new chat [名称]` — 新建群聊和会话，并邀请当前用户',
        '- `/resume [all|here] [N]` — 查看最近 N 条可恢复会话；Codex 默认跨目录，`here` 只看当前目录',
        '- `/resume use <候选 ID>` — 恢复 `/resume` 列出的会话',
        ...codexCommands,
        '- `/cd <绝对路径>` — 切换工作目录并重置会话（管理员）；项目群请用 `/project bind`',
        '- `/ws` 或 `/ws list` — 列出当前聊天的命名工作目录（管理员）',
        '- `/ws save <名称>` — 保存当前工作目录（管理员）',
        '- `/ws use <名称>` — 切换到已保存的工作目录并重置会话（管理员）',
        '- `/ws remove <名称>` — 删除命名工作目录（管理员；别名 `/ws rm`）',
        '',
        '**文件与云盘（管理员）**',
        '- `/files`（别名 `/file`）— 打开单卡片文件浏览器；输入相对路径或文件名直接跳转',
        '- `/files <相对路径>` — 直接查看文件或目录',
        '- `/files upload <相对路径>` — 保存到云盘项目文件夹（同名原地更新）',
        '- 云盘保存需要 `/config` 开启「允许用户身份」并完成 lark-cli 云盘授权',
        '',
        '**状态与运行控制**',
        '- `/status` — 查看 profile、agent、目录、会话、权限和运行状态',
        '- `/stop` — 停止当前聊天正在运行的任务',
        '- `/stop <scope>` — 管理员停止指定 scope 的任务（云文档评论使用 `comment:<scopeHash>`）',
        '- `/timeout` — 查看当前会话的 idle watchdog 设置',
        '- `/timeout <1-120>` — 设置当前会话的 watchdog 分钟数',
        '- `/timeout off` — 关闭当前会话 watchdog；`/timeout default` — 恢复全局默认',
        '- `/timeout comment:<scopeHash> <分钟>` — 管理员设置云文档评论任务 watchdog',
        '- `/reconnect [--wait]` — 管理员重连 WebSocket；`--wait` 会等待当前任务完成',
        '- `/ps` — 管理员列出本机运行中的 bridge，并标出当前进程',
        '- `/exit <ID|序号>` — 管理员停止 `/ps` 列出的指定 bridge 进程',
        '',
        '**账号与配置（管理员）**',
        '- `/account` — 查看当前飞书应用信息',
        '- `/account change` — 修改 App ID、App Secret 并重连',
        '- `/config` — 打开配置卡片，调整回复方式、工具展示、权限和 lark-cli 身份策略',
        '- `/doctor [描述]` — 运行低敏诊断；可附上问题现象',
        '',
        '**访问控制（管理员）**',
        '- `/invite user @某人` — 允许用户私聊使用 bot',
        '- `/invite admin @某人` — 添加管理员',
        '- `/invite group` — 将当前群加入响应群名单',
        '- `/invite all group` — 将 bot 所在的所有群加入响应群名单',
        '- `/remove user @某人` — 移除私聊用户白名单',
        '- `/remove admin @某人` — 移除管理员',
        '- `/remove group` — 将当前群移出响应群名单',
        '',
        '**其他**',
        '- `/doc` — 说明云文档评论中 @bot 的使用方式',
        '- `/help` — 本帮助',
        '',
        `以上管理员命令仅限应用创建者或管理员；其他内容直接交给 ${escapedAgentName}。`,
      ].join('\n'),
    ),
    HR,
    actions([
      { text: '📊 状态', value: { cmd: 'status' }, style: 'primary' },
      { text: '🔁 恢复会话', value: { cmd: 'resume' } },
      { text: '📂 工作目录', value: { cmd: 'ws.list' } },
      { text: '🆕 新会话', value: { cmd: 'new' } },
    ]),
  ]);
}

function escapeMd(s: string): string {
  return s.replace(/([*_`\\])/g, '\\$1');
}

function escapeCode(s: string): string {
  return s.replace(/`/g, "'");
}
