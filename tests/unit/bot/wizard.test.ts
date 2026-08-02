/**
 * 本文件验证飞书应用创建向导申请的基础权限。
 *
 * 群聊免 @ 功能依赖 `im:message.group_msg`，因此首次创建应用时必须把该
 * 权限随注册请求一并提交，避免用户创建完成后仍收不到普通群消息。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdkMock = vi.hoisted(() => ({
  registerApp: vi.fn(),
}));

vi.mock('@larksuite/channel', () => ({
  registerApp: sdkMock.registerApp,
}));

vi.mock('qrcode-terminal', () => ({
  default: { generate: vi.fn() },
}));

import { runRegistrationWizard } from '../../../src/bot/wizard.js';

describe('application registration wizard', () => {
  beforeEach(() => {
    sdkMock.registerApp.mockReset();
    sdkMock.registerApp.mockImplementation(async (options: { onQRCodeReady: (info: { url: string; expireIn: number }) => void }) => {
      options.onQRCodeReady({ url: 'https://example.test/qr', expireIn: 3600 });
      return {
        client_id: 'cli_test',
        client_secret: 'secret',
        user_info: { tenant_brand: 'feishu', open_id: 'ou_owner' },
      };
    });
  });

  it('requests non-mention group message delivery during app creation', async () => {
    await runRegistrationWizard();

    expect(sdkMock.registerApp).toHaveBeenCalledWith(
      expect.objectContaining({
        addons: { scopes: { tenant: ['im:message.group_msg'] } },
      }),
    );
  });
});
