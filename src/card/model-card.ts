/**
 * 本文件生成极简的 Codex 模型设置卡片。
 *
 * 卡片保留当前设置/默认设置摘要、模型/推理强度/应用范围三个下拉框
 * 和一个应用按钮，不罗列模型说明或逐个强度按钮。
 */

import type { NativeModelSummary } from '../agent/native-commands';

/** 描述渲染 Codex 模型选择卡片需要的运行时状态。 */
export interface CodexModelCardOptions {
  /** app-server 当前返回且允许展示的模型摘要。 */
  models: NativeModelSummary[];
  /** 当前会话实际生效的模型标识。 */
  currentModel: string;
  /** 当前会话实际生效的推理强度。 */
  currentReasoningEffort: string;
  /** 全局默认模型的展示文本。 */
  globalDefaultLabel: string;
  /** 当前目录默认模型的展示文本，例如“跟随全局”。 */
  directoryDefaultLabel: string;
  /** 应用范围下拉框的初始值；没有 thread 时默认选目录默认。 */
  initialScope?: 'thread' | 'directory' | 'global' | 'directory-follow';
  /** 卡片顶部需要展示的成功、失败或提示信息。 */
  notice?: string;
}

/** select_static 的单个下拉选项。 */
interface SelectOption {
  text: { tag: 'plain_text'; content: string };
  value: string;
}

/** 已知推理强度的展示顺序，未知值排在最后。 */
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/**
 * 构造极简的 Codex 模型选择卡片。
 *
 * @param options 模型目录、当前设置与可选提示。
 * @returns 可直接发送或更新的飞书 CardKit 2.0 卡片对象。
 */
export function codexModelCard(options: CodexModelCardOptions): object {
  const visibleModels = options.models.filter((model) => !model.hidden);
  if (visibleModels.length === 0) {
    return cardShell([{ tag: 'markdown', content: 'Codex 当前没有返回可选择的模型。' }]);
  }

  // 模型下拉框沿用 app-server 的原生 ID，避免把展示名当作参数传回。
  const modelOptions: SelectOption[] = visibleModels.map((model) => ({
    text: { tag: 'plain_text', content: modelChoiceLabel(model) },
    value: model.id,
  }));
  const currentModelOption =
    modelOptions.find((option) => option.value === options.currentModel)?.value ??
    modelOptions[0]?.value;

  // 推理强度是多个模型能力的并集；用户选中后再由 /model 校验是否支持。
  const effortValues = collectEfforts(visibleModels);
  const effortOptions: SelectOption[] = [
    { text: { tag: 'plain_text', content: '模型默认' }, value: 'default' },
    ...effortValues.map((effort): SelectOption => ({
      text: { tag: 'plain_text', content: effort },
      value: effort,
    })),
  ];
  const currentEffortOption =
    effortOptions.find((option) => option.value === options.currentReasoningEffort)?.value ??
    'default';

  const elements: object[] = [
    { tag: 'markdown', content: summaryContent(options) },
    {
      tag: 'form',
      name: 'codex_model_form',
      elements: [
        {
          tag: 'select_static',
          name: 'model',
          ...(currentModelOption ? { initial_option: currentModelOption } : {}),
          options: modelOptions,
        },
        {
          tag: 'select_static',
          name: 'reasoning_effort',
          initial_option: currentEffortOption,
          options: effortOptions,
        },
        {
          tag: 'select_static',
          name: 'scope',
          initial_option: options.initialScope ?? 'thread',
          options: [
            { text: { tag: 'plain_text', content: '仅当前会话' }, value: 'thread' },
            { text: { tag: 'plain_text', content: '设为目录默认' }, value: 'directory' },
            { text: { tag: 'plain_text', content: '设为全局默认' }, value: 'global' },
            {
              text: { tag: 'plain_text', content: '目录跟随全局' },
              value: 'directory_follow',
            },
          ],
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '应用' },
          type: 'primary',
          form_action_type: 'submit',
          behaviors: [{ type: 'callback', value: { cmd: 'model' } }],
        },
      ],
    },
  ];

  return cardShell(elements);
}

/**
 * 生成卡片顶部的一行当前设置。
 *
 * @param options 模型卡片的完整运行时状态。
 * @returns 可作为 CardKit Markdown 元素内容的文本。
 */
function summaryContent(options: CodexModelCardOptions): string {
  const current =
    `当前模型：\`${escapeCode(options.currentModel)}\`` +
    ` · 当前推理强度：\`${escapeCode(options.currentReasoningEffort)}\``;
  const defaults =
    `目录默认：\`${escapeCode(options.directoryDefaultLabel)}\`` +
    ` · 全局默认：\`${escapeCode(options.globalDefaultLabel)}\``;
  const lines = [current, defaults];
  if (options.notice) lines.push(`> ${escapeMarkdown(options.notice)}`);
  return lines.join('\n');
}

/** 生成下拉框中的模型展示文本。 */
function modelChoiceLabel(model: NativeModelSummary): string {
  const name = model.displayName ?? model.id;
  return model.isDefault ? `${name}（默认）` : name;
}

/** 汇总所有可见模型支持的推理强度并按稳定顺序去重。 */
function collectEfforts(models: NativeModelSummary[]): string[] {
  const values = new Set<string>();
  for (const model of models) {
    for (const effort of model.supportedReasoningEfforts ?? []) {
      values.add(effort.reasoningEffort);
    }
  }
  return [...values].sort((left, right) => {
    const leftIndex = EFFORT_ORDER.indexOf(left.toLowerCase());
    const rightIndex = EFFORT_ORDER.indexOf(right.toLowerCase());
    if (leftIndex === -1 && rightIndex === -1) return left.localeCompare(right);
    if (leftIndex === -1) return 1;
    if (rightIndex === -1) return -1;
    return leftIndex - rightIndex;
  });
}

/**
 * 构造统一的 CardKit 2.0 卡片外壳。
 *
 * @param elements 已按展示顺序排列的卡片 body 元素。
 * @returns 可由飞书 CardKit 发送或更新的完整卡片对象。
 */
function cardShell(elements: object[]): object {
  return {
    schema: '2.0',
    config: { summary: { content: 'Codex 模型设置' } },
    body: { elements },
  };
}

/**
 * 转义 Markdown 控制字符，防止模型描述改变卡片既有排版。
 *
 * @param value 需要展示的普通文本。
 * @returns 可安全插入 Markdown 的文本。
 */
function escapeMarkdown(value: string): string {
  return value.replace(/([*_`\\])/g, '\\$1');
}

/**
 * 转义行内代码中的反引号，保证模型标识和强度文本完整展示。
 *
 * @param value 需要放入 Markdown 行内代码的文本。
 * @returns 不含反引号的安全文本。
 */
function escapeCode(value: string): string {
  return value.replace(/`/g, "'");
}
