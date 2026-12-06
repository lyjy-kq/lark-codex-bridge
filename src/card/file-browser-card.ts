/**
 * 文件浏览器使用的 CardKit 2.0 卡片。
 *
 * 所有视图共用同一张 managed card：目录、搜索结果、文件预览和云盘保存
 * 结果都只是对同一个 messageId 的原地更新，不会每进一层目录就刷一条消息。
 */

import { deepMaskEmails } from './mask-email';
import type {
  BrowserDirectoryEntry,
  BrowserDirectoryPage,
  BrowserFilePreview,
} from '../files/browser';
import { formatBytes } from '../files/browser';

/** 目录卡片需要的展示数据。 */
export interface FileBrowserCardOptions extends BrowserDirectoryPage {
  /** 工作区根目录，展示在卡片顶部。 */
  rootLabel: string;
  /** 可选的错误或提示信息。 */
  notice?: string;
}

/** 文件预览卡片需要的展示数据。 */
export interface FilePreviewCardOptions extends BrowserFilePreview {
  rootLabel: string;
  notice?: string;
}

/** 搜索结果卡片需要的展示数据。 */
export interface FileSearchCardOptions {
  rootLabel: string;
  query: string;
  results: string[];
  indexTruncated: boolean;
}

/** 云盘保存成功卡片需要的展示数据。 */
export interface FileUploadResultCardOptions {
  rootLabel: string;
  relPath: string;
  folderName: string;
  fileName: string;
  url?: string;
  updated: boolean;
}

/** 构造同一套卡片外壳，并统一做邮箱脱敏。 */
function cardShell(elements: object[], summary = '文件浏览器'): object {
  return deepMaskEmails({
    schema: '2.0',
    config: { summary: { content: summary } },
    body: { elements },
  });
}

/** 一行普通 markdown。 */
function markdown(content: string, notation = false): object {
  return {
    tag: 'markdown',
    content,
    ...(notation ? { text_size: 'notation' } : {}),
  };
}

/** 分割线。 */
function hr(): object {
  return { tag: 'hr' };
}

/** 转义会破坏卡片 markdown 的字符。 */
function escapeMd(value: string): string {
  return value.replace(/([*_`\\])/g, '\\$1');
}

/** 行内代码里不能出现反引号。 */
function escapeCode(value: string): string {
  return value.replace(/`/g, "'");
}

/** 过长的文件名在手机上一行放不下，截断展示。 */
function truncateLabel(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** 卡片按钮统一使用 callback 行为。 */
function callbackButton(
  text: string,
  value: Record<string, unknown>,
  primary = false,
): object {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    ...(primary ? { type: 'primary' } : {}),
    behaviors: [{ type: 'callback', value }],
  };
}

/** 把若干按钮排成一行，窄屏会自动换行。 */
function actionRow(buttons: object[]): object {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: 'small',
    columns: buttons.map((button) => ({
      tag: 'column',
      width: 'auto',
      elements: [button],
    })),
  };
}

/**
 * 顶部的路径输入框和“打开 / 搜索”按钮。
 *
 * 输入完整相对路径可以一步跳到任意深度的文件；输入不存在的路径时，
 * 命令层会把它当作关键词在工作区里搜索。
 */
function pathForm(): object[] {
  return [
    {
      // 飞书要求 form_action_type 只能出现在 form 容器内；把输入框和
      // 提交按钮放在同一个 form 里，提交时才能稳定带回 path 的值。
      tag: 'form',
      name: 'files_path_form',
      elements: [
        {
          tag: 'input',
          name: 'path',
          placeholder: {
            tag: 'plain_text',
            content: '输入相对路径或文件名，例如 src/bot/channel.ts',
          },
          input_type: 'text',
        },
        {
          tag: 'button',
          name: 'files_open_btn',
          text: { tag: 'plain_text', content: '打开 / 搜索' },
          type: 'primary',
          form_action_type: 'submit',
          behaviors: [{ type: 'callback', value: { cmd: 'files.open' } }],
        },
      ],
    },
  ];
}

/** 卡片顶部的根目录 + 当前路径说明。 */
function pathHeader(
  title: string,
  rootLabel: string,
  relPath: string,
): string {
  return [
    `**${title}**`,
    `根目录：\`${escapeCode(rootLabel)}\``,
    `当前位置：\`${escapeCode(relPath || '/')}\``,
  ].join('\n');
}

/** 目录里的单行条目：左侧名称，右侧操作按钮。 */
function entryRow(entry: BrowserDirectoryEntry): object {
  const icon = entry.symlink ? '🔗' : entry.kind === 'directory' ? '📁' : '📄';
  const mark = entry.symlink ? ' _（链接）_' : '';
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: 'small',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [
          markdown(
            `${icon} **${escapeMd(truncateLabel(entry.name, 60))}**${mark}`,
          ),
        ],
      },
      {
        tag: 'column',
        width: 'auto',
        elements: [
          callbackButton(entry.kind === 'directory' ? '进入' : '查看', {
            cmd: 'files.open',
            arg: entry.relPath,
          }),
        ],
      },
    ],
  };
}

/** 目录卡片。 */
export function fileBrowserCard(options: FileBrowserCardOptions): object {
  const elements: object[] = [
    markdown(pathHeader('📁 文件浏览器', options.rootLabel, options.relPath)),
    ...pathForm(),
  ];

  if (options.notice) {
    elements.push(markdown(`> ${escapeMd(options.notice)}`));
  }

  elements.push(hr());
  if (options.entries.length === 0) {
    elements.push(markdown('_（空目录）_'));
  } else {
    for (const entry of options.entries) elements.push(entryRow(entry));
  }

  elements.push(hr());

  const navButtons: object[] = [];
  if (options.relPath) {
    navButtons.push(
      callbackButton('⬆️ 上级', {
        cmd: 'files.open',
        arg: parentPath(options.relPath),
      }),
    );
  }
  navButtons.push(callbackButton('🏠 根目录', { cmd: 'files.home' }));
  navButtons.push(
    callbackButton('🔄 刷新', { cmd: 'files.open', arg: options.relPath }),
  );
  elements.push(actionRow(navButtons));

  if (options.totalPages > 1) {
    const pager: object[] = [];
    if (options.page > 1) {
      pager.push(
        callbackButton('⬅️ 上一页', {
          cmd: 'files.page',
          arg: JSON.stringify({
            path: options.relPath,
            page: options.page - 1,
          }),
        }),
      );
    }
    if (options.page < options.totalPages) {
      pager.push(
        callbackButton('下一页 ➡️', {
          cmd: 'files.page',
          arg: JSON.stringify({
            path: options.relPath,
            page: options.page + 1,
          }),
        }),
      );
    }
    if (pager.length > 0) elements.push(actionRow(pager));
    elements.push(
      markdown(
        `_第 ${options.page}/${options.totalPages} 页 · 共 ${options.totalEntries} 项_`,
        true,
      ),
    );
  }

  const hiddenNote =
    options.hiddenCount > 0
      ? ` · 已隐藏 ${options.hiddenCount} 个重型目录（.git / node_modules）`
      : ' · 已隐藏 .git / node_modules';
  elements.push(
    markdown(`_只读浏览${hiddenNote}；需要时可直接输入路径打开_`, true),
  );

  return cardShell(elements);
}

/** 文件预览卡片。 */
export function filePreviewCard(options: FilePreviewCardOptions): object {
  const elements: object[] = [
    markdown(pathHeader('📄 文件预览', options.rootLabel, options.relPath)),
    ...pathForm(),
    hr(),
    markdown(
      `大小：\`${formatBytes(options.size)}\` · 行数：\`${options.lineCount}\`${options.truncated ? '（预览部分）' : ''} · 第 \`${options.page}/${options.totalPages}\` 页`,
    ),
  ];

  if (options.notice) {
    elements.push(markdown(`> ${escapeMd(options.notice)}`));
  }

  if (options.truncated) {
    elements.push(
      markdown(
        '_⚠️ 文件超过 400 KB，仅展示前 400 KB；保存到飞书云盘时仍会使用完整文件。_',
        true,
      ),
    );
  }

  if (options.binary) {
    elements.push(
      markdown(
        '**二进制文件**\n该类型无法在卡片里预览。点击下方「保存到飞书」后，可在飞书云盘里打开。',
      ),
    );
  } else {
    elements.push(markdown(codeBlock(options.content, options.language)));
  }

  elements.push(hr());

  if (options.totalPages > 1) {
    const pager: object[] = [];
    if (options.page > 1) {
      pager.push(
        callbackButton('⬅️ 上一页', {
          cmd: 'files.page',
          arg: JSON.stringify({
            path: options.relPath,
            page: options.page - 1,
          }),
        }),
      );
    }
    if (options.page < options.totalPages) {
      pager.push(
        callbackButton('下一页 ➡️', {
          cmd: 'files.page',
          arg: JSON.stringify({
            path: options.relPath,
            page: options.page + 1,
          }),
        }),
      );
    }
    if (pager.length > 0) elements.push(actionRow(pager));
  }

  elements.push(
    actionRow([
      callbackButton('⬆️ 目录', {
        cmd: 'files.open',
        arg: parentPath(options.relPath),
      }),
      callbackButton('🏠 根目录', { cmd: 'files.home' }),
      callbackButton(
        '📤 保存到飞书',
        { cmd: 'files.upload', arg: options.relPath },
        true,
      ),
    ]),
  );
  elements.push(
    markdown(
      '_保存到飞书云盘不经过 Codex；同名文件会原地更新，链接保持不变。_',
      true,
    ),
  );

  return cardShell(elements, '文件预览');
}

/** 文件名/路径搜索结果卡片。 */
export function fileSearchCard(options: FileSearchCardOptions): object {
  const elements: object[] = [
    markdown(
      [
        '**🔎 文件搜索**',
        `根目录：\`${escapeCode(options.rootLabel)}\``,
        `关键词：\`${escapeCode(options.query)}\``,
      ].join('\n'),
    ),
    ...pathForm(),
    hr(),
  ];

  if (options.results.length === 0) {
    elements.push(
      markdown(
        '没有匹配文件。\n\n可以输入更完整的相对路径直接打开，或换一个关键词。',
      ),
    );
  } else {
    for (const result of options.results) {
      const name = result.split('/').pop() ?? result;
      elements.push({
        tag: 'column_set',
        flex_mode: 'flow',
        horizontal_spacing: 'small',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            elements: [
              markdown(
                `📄 **${escapeMd(name)}**\n\`${escapeCode(result)}\``,
              ),
            ],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [
              callbackButton('查看', {
                cmd: 'files.open',
                arg: result,
              }),
            ],
          },
        ],
      });
    }
  }

  if (options.indexTruncated) {
    elements.push(
      markdown(
        '_⚠️ 搜索索引达到 4000 个文件上限，结果可能不完整；请输入更精确的路径。_',
        true,
      ),
    );
  }
  if (options.results.length >= 20) {
    elements.push(
      markdown('_仅显示前 20 条，输入更精确的关键词可以缩小范围。_', true),
    );
  }

  elements.push(hr());
  elements.push(
    actionRow([
      callbackButton('🏠 根目录', { cmd: 'files.home' }),
      callbackButton('🔄 重新搜索', {
        cmd: 'files.search',
        arg: options.query,
      }),
    ]),
  );

  return cardShell(elements, '文件搜索');
}

/** 云盘上传中的过渡卡片。 */
export function fileUploadingCard(options: {
  rootLabel: string;
  relPath: string;
  folderName: string;
  fileName: string;
}): object {
  return cardShell(
    [
      markdown(
        [
          '⏳ **正在保存到飞书云盘**',
          '',
          `文件：\`${escapeCode(options.relPath)}\``,
          `目标：\`我的空间 / ${escapeCode(options.folderName)} / ${escapeCode(options.fileName)}\``,
          '',
          '_上传完成后本卡片会自动更新，不需要重复点击。_',
        ].join('\n'),
      ),
    ],
    '正在保存到云盘',
  );
}

/** 云盘保存成功卡片。 */
export function fileUploadResultCard(
  options: FileUploadResultCardOptions,
): object {
  const location = `我的空间 / ${options.folderName} / ${options.fileName}`;
  const lines = [
    '✅ **已保存到飞书云盘**',
    '',
    `位置：\`${escapeCode(location)}\``,
    `状态：${options.updated ? '**已更新**（原链接不变）' : '**已新增**'}`,
  ];
  if (options.url) {
    lines.push('', `[🔗 打开云盘文件](${options.url})`);
  } else {
    lines.push(
      '',
      '_云盘已保存，但接口没有返回链接；可在“我的空间”对应项目文件夹里查看。_',
    );
  }

  return cardShell(
    [
      markdown(lines.join('\n')),
      hr(),
      actionRow([
        callbackButton('返回文件', {
          cmd: 'files.open',
          arg: options.relPath,
        }),
        callbackButton('🏠 根目录', { cmd: 'files.home' }),
      ]),
    ],
    '已保存到云盘',
  );
}

/** 操作失败卡片；带返回文件/重试按钮，避免用户重新逐层查找。 */
export function fileActionErrorCard(options: {
  rootLabel: string;
  message: string;
  relPath?: string;
  /** 目录错误等场景不需要“重试保存”。 */
  retry?: boolean;
}): object {
  const buttons: object[] = [];
  if (options.relPath) {
    buttons.push(
      callbackButton('返回文件', {
        cmd: 'files.open',
        arg: options.relPath,
      }),
    );
    if (options.retry !== false) {
      buttons.push(
        callbackButton(
          '重试保存',
          { cmd: 'files.upload', arg: options.relPath },
          true,
        ),
      );
    }
  }
  buttons.push(callbackButton('🏠 根目录', { cmd: 'files.home' }));

  return cardShell(
    [
      markdown(
        [
          '❌ **操作失败**',
          '',
          escapeMd(options.message),
          '',
          `根目录：\`${escapeCode(options.rootLabel)}\``,
        ].join('\n'),
      ),
      hr(),
      actionRow(buttons),
    ],
    '操作失败',
  );
}

/** 用足够长的围栏包住文件内容，避免正文里的 ``` 提前结束代码块。 */
function codeBlock(content: string, language: string): string {
  let fence = '```';
  while (content.includes(fence)) fence += '`';
  return `${fence}${language}\n${content}\n${fence}`;
}

/** 相对路径的父目录；根目录返回空字符串。 */
function parentPath(relPath: string): string {
  const index = relPath.lastIndexOf('/');
  return index >= 0 ? relPath.slice(0, index) : '';
}
