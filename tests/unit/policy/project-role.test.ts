/**
 * 本文件验证项目角色对 Codex 沙箱权限的强制边界。
 */

import { describe, expect, it } from 'vitest';
import { codexCapability } from '../../../src/agent/capability';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { evaluateRunPolicy } from '../../../src/policy/run-policy';

function profile() {
  return createDefaultProfileConfig({
    agentKind: 'codex',
    accounts: {
      app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' },
    },
    codex: { binaryPath: 'codex' },
  });
}

function check(role: 'planner' | 'implementer' | 'reviewer', implementerWrite = true) {
  const current = profile();
  return evaluateRunPolicy({
    scope: { source: 'im', chatId: 'chat-a', actorId: 'user-a' },
    attachments: [],
    prompt: 'inspect',
    requestedCwd: process.cwd(),
    cwdRealpath: process.cwd(),
    access: { ok: true, reason: 'allowed-user' },
    capability: codexCapability(current),
    profileConfig: current,
    now: Date.now(),
    projectId: 'project-a',
    projectRole: role,
    projectImplementerWrite: implementerWrite,
  });
}

describe('project role policy', () => {
  it('forces planner and reviewer to read-only', () => {
    expect(check('planner')).toMatchObject({ ok: true, accessMode: 'read-only', sandbox: 'read-only' });
    expect(check('reviewer')).toMatchObject({ ok: true, accessMode: 'read-only', sandbox: 'read-only' });
  });

  it('allows implementer writes only when the project enables them', () => {
    expect(check('implementer')).toMatchObject({ ok: true, accessMode: 'full', sandbox: 'danger-full-access' });
    expect(check('implementer', false)).toMatchObject({ ok: true, accessMode: 'read-only', sandbox: 'read-only' });
  });
});

