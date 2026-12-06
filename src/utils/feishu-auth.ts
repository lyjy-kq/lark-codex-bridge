import type { TenantBrand } from '../config/schema';

const ENDPOINTS: Record<TenantBrand, string> = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
};

export interface ValidationResult {
  ok: boolean;
  reason?: string;
  botName?: string;
  botOpenId?: string;
}

interface TokenResp {
  code?: number;
  msg?: string;
  tenant_access_token?: string;
}

interface BotInfoResp {
  code?: number;
  bot?: {
    activate_status?: number;
    app_name?: string;
    open_id?: string;
  };
}

/**
 * Validate app credentials by exchanging them for a tenant_access_token. If
 * that succeeds, also try to fetch the bot's display name (best-effort).
 */
export async function validateAppCredentials(
  appId: string,
  appSecret: string,
  tenant: TenantBrand,
): Promise<ValidationResult> {
  const base = ENDPOINTS[tenant];
  let resp: Response;
  try {
    resp = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
  } catch (err) {
    return { ok: false, reason: `网络错误：${err instanceof Error ? err.message : String(err)}` };
  }
  if (!resp.ok) return { ok: false, reason: `HTTP ${resp.status}` };

  let data: TokenResp;
  try {
    data = (await resp.json()) as TokenResp;
  } catch {
    return { ok: false, reason: '响应不是合法 JSON' };
  }
  if (data.code !== 0 || !data.tenant_access_token) {
    const code = data.code ?? 0;
    const hint = describeAuthErrorCode(code, appId, tenant);
    return {
      ok: false,
      reason: `code=${data.code ?? '?'} msg=${data.msg ?? '<no msg>'}${hint ? `（${hint}）` : ''}`,
    };
  }

  const info = await fetchBotInfo(base, data.tenant_access_token).catch(() => undefined);
  return { ok: true, botName: info?.bot?.app_name, botOpenId: info?.bot?.open_id };
}

/** 把高频飞书鉴权错误翻译成可操作的提示。 */
function describeAuthErrorCode(code: number, appId: string, tenant: TenantBrand): string {
  const consoleBase = tenant === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  switch (code) {
    case 10014:
      return 'App Secret 不正确，请在飞书开放平台重新复制最新 Secret';
    case 21001:
      return (
        `飞书拒绝访问（21001）：请打开 ${consoleBase}/app/${appId}/baseinfo ` +
        '确认应用已启用并发布、使用企业自建应用、未开启 IP 白名单；个人版租户可能不支持自建应用'
      );
    default:
      return '';
  }
}

async function fetchBotInfo(base: string, token: string): Promise<BotInfoResp | undefined> {
  const resp = await fetch(`${base}/open-apis/bot/v3/info`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) return undefined;
  return (await resp.json()) as BotInfoResp;
}
