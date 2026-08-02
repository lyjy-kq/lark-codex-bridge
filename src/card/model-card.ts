/**
 * 本文件负责生成 Codex 模型与推理强度的交互选择卡片。
 *
 * 卡片从 app-server 返回的模型目录动态构建按钮，用户点击即可复用
 * `/model` 的现有校验与持久化流程，无需手工输入模型或强度参数。
 */

import type { NativeModelSummary } from '../agent/native-commands';
import { DEFAULT_MODEL } from '../agent/models';

/** 描述渲染 Codex 模型选择卡片需要的运行时状态。 */
export interface CodexModelCardOptions {
  /** app-server 当前返回且允许展示的模型摘要。 */
  models: NativeModelSummary[];
  /** 当前会话实际生效的模型标识。 */
  currentModel: string;
  /** 当前会话实际生效的推理强度。 */
  currentReasoningEffort: string;
  /** 当前会话是否已有可更新设置的 Codex thread。 */
  canSwitch: boolean;
  /** 卡片顶部需要展示的成功、失败或提示信息。 */
  notice?: string;
}

/** 描述卡片中单个模型操作按钮的渲染信息。 */
interface ModelButtonSpec {
  /** 按钮上展示给用户的简短文本。 */
  text: string;
  /** 点击后作为 `/model` 参数转发的完整参数字符串；省略表示仅刷新卡片。 */
  arg?: string;
  /** 是否以主按钮样式突出当前选中的设置。 */
  primary?: boolean;
}

/** 每一行最多渲染的模型操作按钮数量，避免窄屏客户端挤压按钮。 */
const BUTTONS_PER_ROW = 4;

/**
 * 构造包含模型、推理强度和恢复默认操作的 CardKit 2.0 卡片。
 *
 * @param options 模型目录、当前设置与可切换状态。
 * @returns 可直接发送或更新的飞书 CardKit 2.0 卡片对象。
 */
export function codexModelCard(options: CodexModelCardOptions): object {
  const visibleModels = options.models.filter((model) => !model.hidden);
  const elements: object[] = [
    {
      tag: 'markdown',
      content: overviewContent(options),
    },
  ];

  if (visibleModels.length === 0) {
    elements.push({ tag: 'hr' });
    elements.push({ tag: 'markdown', content: 'Codex 当前没有返回可选择的模型。' });
    return cardShell(elements);
  }

  elements.push({ tag: 'hr' });
  for (const model of visibleModels) {
    const current = isCurrentModel(model, options.currentModel);
    elements.push({
      tag: 'markdown',
      content: modelContent(model, current),
    });

    if (options.canSwitch) {
      for (const row of splitButtonRows(modelButtons(model, current, options.currentReasoningEffort))) {
        elements.push(buttonRow(row));
      }
    }
  }

  if (options.canSwitch) {
    elements.push({ tag: 'hr' });
    elements.push({ tag: 'markdown', content: '**恢复默认设置**' });
    elements.push(
      buttonRow([
        { text: '恢复模型默认', arg: DEFAULT_MODEL },
        { text: '恢复强度默认', arg: `effort ${DEFAULT_MODEL}` },
        { text: '全部恢复默认', arg: `${DEFAULT_MODEL} ${DEFAULT_MODEL}` },
        { text: '刷新', primary: false },
      ]),
    );
  }

  return cardShell(elements);
}

/**
 * 生成卡片顶部的当前设置、可操作状态和可选反馈文案。
 *
 * @param options 模型卡片的完整运行时状态。
 * @returns 可作为 CardKit Markdown 元素内容的文本。
 */
function overviewContent(options: CodexModelCardOptions): string {
  const lines = [
    '🤖 **Codex 模型与推理强度**',
    '',
    `当前模型：\`${escapeCode(options.currentModel)}\``,
    `当前推理强度：\`${escapeCode(options.currentReasoningEffort)}\``,
    '',
    options.canSwitch
      ? '点击目标模型下的推理强度即可立即切换，无需输入命令。'
      : '请先发送一条任务创建 Codex thread；创建后即可在本卡片中切换。',
  ];

  if (options.notice) {
    lines.push('', `> ${escapeMarkdown(options.notice)}`);
  }
  return lines.join('\n');
}

/**
 * 生成单个模型的名称、标识、描述和能力说明。
 *
 * @param model 需要展示的原生模型摘要。
 * @param current 该模型是否为当前会话正在使用的模型。
 * @returns 可作为 CardKit Markdown 元素内容的文本。
 */
function modelContent(model: NativeModelSummary, current: boolean): string {
  const currentMark = current ? ' · **当前使用**' : '';
  const defaultMark = model.isDefault ? ' · 默认模型' : '';
  const description = model.description ? `\n${escapeMarkdown(model.description)}` : '';
  return (
    `**${escapeMarkdown(model.displayName ?? model.id)}**${currentMark}${defaultMark}\n` +
    `模型 ID：\`${escapeCode(model.id)}\`\n` +
    `支持推理：${formatEfforts(model)}${description}`
  );
}

/**
 * 根据模型支持的能力生成“模型默认”和具体推理强度按钮。
 *
 * @param model 需要生成操作按钮的原生模型摘要。
 * @param current 该模型是否为当前会话正在使用的模型。
 * @param currentReasoningEffort 当前会话实际生效的推理强度。
 * @returns 按照模型能力排列的按钮描述列表。
 */
function modelButtons(
  model: NativeModelSummary,
  current: boolean,
  currentReasoningEffort: string,
): ModelButtonSpec[] {
  const defaultLabel = model.defaultReasoningEffort
    ? `默认（${model.defaultReasoningEffort}）`
    : '模型默认';
  const defaultSelected =
    current &&
    model.defaultReasoningEffort !== undefined &&
    currentReasoningEffort === model.defaultReasoningEffort;
  const buttons: ModelButtonSpec[] = [
    {
      text: defaultSelected ? `✓ ${defaultLabel}` : defaultLabel,
      arg: `${model.id} ${DEFAULT_MODEL}`,
      primary: defaultSelected,
    },
  ];

  for (const effort of model.supportedReasoningEfforts ?? []) {
    const selected = current && currentReasoningEffort === effort.reasoningEffort;
    buttons.push({
      text: selected ? `✓ ${effort.reasoningEffort}` : effort.reasoningEffort,
      arg: `${model.id} ${effort.reasoningEffort}`,
      primary: selected,
    });
  }
  return buttons;
}

/**
 * 将数量不定的按钮按适合飞书窄屏显示的行数分组。
 *
 * @param buttons 尚未分行的按钮描述列表。
 * @returns 每个子数组代表卡片中的一行按钮。
 */
function splitButtonRows(buttons: ModelButtonSpec[]): ModelButtonSpec[][] {
  const rows: ModelButtonSpec[][] = [];
  for (let index = 0; index < buttons.length; index += BUTTONS_PER_ROW) {
    rows.push(buttons.slice(index, index + BUTTONS_PER_ROW));
  }
  return rows;
}

/**
 * 将一行按钮描述转换为 CardKit 2.0 的列布局元素。
 *
 * @param buttons 同一行内需要展示的按钮描述。
 * @returns 可放入卡片 body 的列布局对象。
 */
function buttonRow(buttons: ModelButtonSpec[]): object {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: 'small',
    columns: buttons.map((button) => ({
      tag: 'column',
      width: 'auto',
      elements: [callbackButton(button)],
    })),
  };
}

/**
 * 创建一个会将参数回送至 `/model` 命令处理器的 CardKit 按钮。
 *
 * @param spec 按钮文字、参数和主次样式。
 * @returns 可放入 CardKit 列元素的按钮对象。
 */
function callbackButton(spec: ModelButtonSpec): object {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: spec.text },
    ...(spec.primary ? { type: 'primary' } : {}),
    behaviors: [
      {
        type: 'callback',
        value: {
          cmd: 'model',
          ...(spec.arg ? { arg: spec.arg } : {}),
        },
      },
    ],
  };
}

/**
 * 判断模型摘要是否对应当前会话的实际模型标识。
 *
 * @param model 待比较的原生模型摘要。
 * @param currentModel 当前会话保存的模型标识。
 * @returns 两者匹配时返回 true。
 */
function isCurrentModel(model: NativeModelSummary, currentModel: string): boolean {
  return model.id === currentModel || model.model === currentModel;
}

/**
 * 格式化模型支持的推理强度列表。
 *
 * @param model 需要读取推理强度能力的原生模型摘要。
 * @returns 面向卡片 Markdown 展示的推理强度文本。
 */
function formatEfforts(model: NativeModelSummary): string {
  const efforts = model.supportedReasoningEfforts ?? [];
  if (efforts.length === 0) return '未返回可用强度';
  return efforts.map((effort) => `\`${escapeCode(effort.reasoningEffort)}\``).join('、');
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
