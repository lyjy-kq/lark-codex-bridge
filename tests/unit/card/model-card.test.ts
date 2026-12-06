/**
 * 本文件验证 Codex 模型选择卡片的关键交互载荷。
 *
 * 测试确保模型和推理强度都会被渲染为可提交表单，
 * 避免 `/model` 退化为需要用户手工输入参数的文本说明。
 */

import { describe, expect, it } from 'vitest';
import { codexModelCard } from '../../../src/card/model-card.js';

/** 验证模型卡片为每种可用操作生成可分发的 `/model` 参数。 */
describe('Codex 模型选择卡片', () => {
  /** 验证卡片保留模型、强度、应用范围三个下拉框和一个提交按钮。 */
  it('renders a compact model and effort form', () => {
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
      globalDefaultLabel: '未设置（Codex 默认）',
      directoryDefaultLabel: '跟随全局',
    });
    const rendered = JSON.stringify(card);

    expect(rendered).toContain('当前模型');
    expect(rendered).toContain('"tag":"form"');
    expect(rendered).toContain('"name":"model"');
    expect(rendered).toContain('"name":"reasoning_effort"');
    expect(rendered).toContain('"name":"scope"');
    expect(rendered).toContain('"value":"directory"');
    expect(rendered).toContain('"value":"global"');
    expect(rendered).toContain('"value":"directory_follow"');
    expect(rendered).toContain('"value":"deepseek-v4-flash"');
    expect(rendered).toContain('"value":"deepseek-v4-pro"');
    expect(rendered).toContain('"value":"max"');
    expect(rendered).toContain('"cmd":"model"');
    expect(rendered).not.toContain('恢复默认');
    expect(rendered).not.toContain('模型 ID：');
  });
});
