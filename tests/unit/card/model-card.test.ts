/**
 * 本文件验证 Codex 模型选择卡片的关键交互载荷。
 *
 * 测试确保模型、推理强度和恢复默认操作都会被渲染为可点击回调，
 * 避免 `/model` 退化为需要用户手工输入参数的文本说明。
 */

import { describe, expect, it } from 'vitest';
import { codexModelCard } from '../../../src/card/model-card.js';

/** 验证模型卡片为每种可用操作生成可分发的 `/model` 参数。 */
describe('Codex 模型选择卡片', () => {
  /** 验证模型、强度和默认恢复均可由按钮直接触发。 */
  it('renders direct callbacks for model, effort and default selections', () => {
    const card = codexModelCard({
      models: [
        {
          id: 'deepseek-v4-flash',
          displayName: 'DeepSeek V4 Flash',
          isDefault: true,
          defaultReasoningEffort: 'high',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low' },
            { reasoningEffort: 'high' },
            { reasoningEffort: 'max' },
          ],
        },
        {
          id: 'deepseek-v4-pro',
          displayName: 'DeepSeek V4 Pro',
          defaultReasoningEffort: 'high',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low' },
            { reasoningEffort: 'high' },
            { reasoningEffort: 'max' },
          ],
        },
      ],
      currentModel: 'deepseek-v4-flash',
      currentReasoningEffort: 'high',
      canSwitch: true,
    });
    const rendered = JSON.stringify(card);

    expect(rendered).toContain('当前模型');
    expect(rendered).toContain('"cmd":"model"');
    expect(rendered).toContain('"arg":"deepseek-v4-flash high"');
    expect(rendered).toContain('"arg":"deepseek-v4-pro max"');
    expect(rendered).toContain('"arg":"effort default"');
    expect(rendered).toContain('"arg":"default default"');
  });
});
