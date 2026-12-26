import crypto from 'node:crypto';
import {
  getSupabaseAdmin,
  getSupabaseServiceClient,
  isSupabaseServerConfigured,
} from './serverSupabase.ts';

export interface EncryptedWorkspaceWhatsAppRecord {
  phoneNumberId: string;
  wabaId?: string;
  displayPhone: string;
  verifiedName?: string;
  encryptedAccessToken: string;
  tokenHint: string;
  connectionMode: 'embedded' | 'manual';
  connectedAt: string;
  connectedByUid?: string;
  connectedByName?: string;
}

export interface ResolvedWhatsAppConfig {
  accessToken: string;
  phoneNumberId: string;
  wabaId: string;
  verifyToken: string;
  appSecret: string;
  displayPhone: string;
  verifiedName: string;
  tokenHint: string;
  configured: boolean;
  source: 'workspace_embedded' | 'workspace_manual' | 'platform_default' | 'none';
  connectedAt?: string;
}

export interface MetaEmbeddedSignupPublicConfig {
  enabled: boolean;
  appId: string;
  configId: string;
}

const NUMERIC_META_ID_RE = /^\d{5,30}$/;

// Fast in-memory cache (auto-hydrated from Supabase; cleared on save/disconnect)
const workspaceWaCache = new Map<
  string,
  { record: EncryptedWorkspaceWhatsAppRecord | null; cachedAt: number }
>();

function getEncryptionKey(): Buffer {
  const seed =
    (process.env.WHATSAPP_TOKEN_ENCRYPTION_KEY || '').trim() ||
    (process.env.WHATSAPP_APP_SECRET || '').trim() ||
    (process.env.MEDIA_STREAM_SECRET || '').trim() ||
    (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim() ||
    'relaytone-local-dev-wa-key';
  return crypto.createHash('sha256').update(`relaytone-wa-v1:${seed}`).digest();
}

export function encryptWaAccessToken(plainToken: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainToken, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptWaAccessToken(payload: string): string {
  if (!payload || !payload.startsWith('v1:')) return '';
  const parts = payload.split(':');
  if (parts.length !== 4) return '';
  try {
    const key = getEncryptionKey();
    const iv = Buffer.from(parts[1], 'hex');
    const tag = Buffer.from(parts[2], 'hex');
    const encrypted = Buffer.from(parts[3], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function maskTokenHint(token: string): string {
  const clean = token.trim();
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

export function isValidMetaNumericId(id: string): boolean {
  return NUMERIC_META_ID_RE.test(String(id || '').trim());
}

export function getPlatformDefaultWhatsAppConfig(): ResolvedWhatsAppConfig {
  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const phoneNumberId = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const verifyToken = (process.env.WHATSAPP_VERIFY_TOKEN || '').trim();
  const appSecret = (process.env.WHATSAPP_APP_SECRET || '').trim();
  const displayPhone = (process.env.WHATSAPP_DISPLAY_PHONE || '').trim();
  const configured = Boolean(accessToken && phoneNumberId);
  return {
    accessToken,
    phoneNumberId,
    wabaId: '',
    verifyToken,
    appSecret,
    displayPhone,
    verifiedName: '',
    tokenHint: configured ? maskTokenHint(accessToken) : '',
    configured,
    source: configured ? 'platform_default' : 'none',
  };
}

export function getMetaEmbeddedSignupConfig(): MetaEmbeddedSignupPublicConfig {
  const appId = (process.env.META_APP_ID || '').trim();
  const configId = (process.env.META_EMBEDDED_SIGNUP_CONFIG_ID || '').trim();
  const appSecret = (process.env.WHATSAPP_APP_SECRET || '').trim();
  return {
    enabled: Boolean(appId && configId && appSecret),
    appId,
    configId,
  };
}

function extractEncryptedRecord(safetyObj: unknown): EncryptedWorkspaceWhatsAppRecord | null {
  if (!safetyObj || typeof safetyObj !== 'object') return null;
  const raw = (safetyObj as Record<string, unknown>)._whatsappConnection;
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const phoneNumberId = typeof rec.phoneNumberId === 'string' ? rec.phoneNumberId.trim() : '';
  const encryptedAccessToken =
    typeof rec.encryptedAccessToken === 'string' ? rec.encryptedAccessToken.trim() : '';
  if (!phoneNumberId || !encryptedAccessToken) return null;
  return {
    phoneNumberId,
    wabaId: typeof rec.wabaId === 'string' ? rec.wabaId.trim() : undefined,
    displayPhone: typeof rec.displayPhone === 'string' ? rec.displayPhone.trim() : '',
    verifiedName: typeof rec.verifiedName === 'string' ? rec.verifiedName.trim() : undefined,
    encryptedAccessToken,
    tokenHint: typeof rec.tokenHint === 'string' ? rec.tokenHint.trim() : '••••••••',
    connectionMode: rec.connectionMode === 'embedded' ? 'embedded' : 'manual',
    connectedAt:
      typeof rec.connectedAt === 'string' ? rec.connectedAt : new Date().toISOString(),
    connectedByUid: typeof rec.connectedByUid === 'string' ? rec.connectedByUid : undefined,
    connectedByName: typeof rec.connectedByName === 'string' ? rec.connectedByName : undefined,
  };
}

function recordToResolvedConfig(rec: EncryptedWorkspaceWhatsAppRecord): ResolvedWhatsAppConfig {
  const platform = getPlatformDefaultWhatsAppConfig();
  const decryptedToken = decryptWaAccessToken(rec.encryptedAccessToken);
  if (!decryptedToken || !rec.phoneNumberId) {
    return platform;
  }
  return {
    accessToken: decryptedToken,
    phoneNumberId: rec.phoneNumberId,
    wabaId: rec.wabaId || '',
    verifyToken: platform.verifyToken,
    appSecret: platform.appSecret,
    displayPhone: rec.displayPhone || `Phone ID ${rec.phoneNumberId.slice(-6)}`,
    verifiedName: rec.verifiedName || '',
    tokenHint: rec.tokenHint || maskTokenHint(decryptedToken),
    configured: true,
    source: rec.connectionMode === 'embedded' ? 'workspace_embedded' : 'workspace_manual',
    connectedAt: rec.connectedAt,
  };
}

export async function getWorkspaceWhatsAppConfig(
  workspaceId?: string,
): Promise<ResolvedWhatsAppConfig> {
  const platform = getPlatformDefaultWhatsAppConfig();
  if (!workspaceId) return platform;

  const cached = workspaceWaCache.get(workspaceId);
  if (cached && Date.now() - cached.cachedAt < 60_000) {
    return cached.record ? recordToResolvedConfig(cached.record) : platform;
  }

  if (!isSupabaseServerConfigured()) {
    return platform;
  }

  try {
    const db = getSupabaseServiceClient() || getSupabaseAdmin();
    const { data: rows } = await db
      .from('user_agent_settings')
      .select('agent_safety, updated_at')
      .eq('workspace_id', workspaceId)
      .order('updated_at', { ascending: false })
      .limit(10);

    let found: EncryptedWorkspaceWhatsAppRecord | null = null;
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const rec = extractEncryptedRecord((row as Record<string, unknown>).agent_safety);
        if (rec) {
          found = rec;
          break;
        }
      }
    }
    workspaceWaCache.set(workspaceId, { record: found, cachedAt: Date.now() });
    return found ? recordToResolvedConfig(found) : platform;
  } catch {
    return platform;
  }
}

export async function saveWorkspaceWhatsAppConnection(params: {
  workspaceId: string;
  ownerUserId: string;
  record: EncryptedWorkspaceWhatsAppRecord;
}): Promise<void> {
  workspaceWaCache.set(params.workspaceId, {
    record: params.record,
    cachedAt: Date.now(),
  });

  if (!isSupabaseServerConfigured()) return;

  const db = getSupabaseServiceClient() || getSupabaseAdmin();
  const { data: existing } = await db
    .from('user_agent_settings')
    .select('id, user_id, agents, agent_safety, campaigns, business_verification, support_tickets')
    .eq('workspace_id', params.workspaceId)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  const existingRow = (existing as Record<string, unknown> | null) || null;
  const targetUserId =
    existingRow && typeof existingRow.user_id === 'string'
      ? existingRow.user_id
      : params.ownerUserId;
  const prevSafety =
    existingRow?.agent_safety && typeof existingRow.agent_safety === 'object'
      ? { ...(existingRow.agent_safety as Record<string, unknown>) }
      : {};

  prevSafety._whatsappConnection = params.record;

  const { error } = await db.from('user_agent_settings').upsert(
    {
      workspace_id: params.workspaceId,
      user_id: targetUserId,
      agents: Array.isArray(existingRow?.agents) ? existingRow.agents : [],
      agent_safety: prevSafety,
      campaigns: Array.isArray(existingRow?.campaigns) ? existingRow.campaigns : [],
      business_verification:
        existingRow?.business_verification && typeof existingRow.business_verification === 'object'
          ? existingRow.business_verification
          : {},
      support_tickets: Array.isArray(existingRow?.support_tickets)
        ? existingRow.support_tickets
        : [],
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'workspace_id,user_id' },
  );

  if (error) {
    throw new Error(`Could not save workspace WhatsApp connection: ${error.message}`);
  }
}

export async function deleteWorkspaceWhatsAppConnection(workspaceId: string): Promise<void> {
  workspaceWaCache.set(workspaceId, { record: null, cachedAt: Date.now() });
  if (!isSupabaseServerConfigured()) return;

  const db = getSupabaseServiceClient() || getSupabaseAdmin();
  const { data: rows } = await db
    .from('user_agent_settings')
    .select('id, user_id, agent_safety')
    .eq('workspace_id', workspaceId);

  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    const rec = row as Record<string, unknown>;
    if (rec.agent_safety && typeof rec.agent_safety === 'object') {
      const safetyCopy = { ...(rec.agent_safety as Record<string, unknown>) };
      if ('_whatsappConnection' in safetyCopy) {
        delete safetyCopy._whatsappConnection;
        await db
          .from('user_agent_settings')
          .update({ agent_safety: safetyCopy, updated_at: new Date().toISOString() })
          .eq('workspace_id', workspaceId)
          .eq('user_id', String(rec.user_id || ''));
      }
    }
  }
}

export interface WebhookWorkspaceRoute {
  workspaceId: string;
  ownerUserId: string;
  agents: Record<string, unknown>[];
  safety: Record<string, unknown>;
  waConfig: ResolvedWhatsAppConfig;
}

/**
 * Routes an incoming Meta webhook to the exact workspace owning `metadata.phone_number_id`.
 * Falls back cleanly to the platform default workspace only if the webhook arrived on the
 * shared platform default phone number ID.
 */
export async function resolveWebhookWorkspaceRoute(
  incomingPhoneNumberId?: string,
): Promise<WebhookWorkspaceRoute | null> {
  if (!isSupabaseServerConfigured()) return null;

  const db = getSupabaseServiceClient() || getSupabaseAdmin();
  const { data: rows } = await db
    .from('user_agent_settings')
    .select('workspace_id, user_id, agents, agent_safety, updated_at')
    .order('updated_at', { ascending: false })
    .limit(200);

  if (!Array.isArray(rows) || rows.length === 0) return null;

  const cleanIncomingId = String(incomingPhoneNumberId || '').trim();

  // 1) Exact match on per-workspace connected phone_number_id
  if (cleanIncomingId) {
    for (const rawRow of rows) {
      const row = rawRow as Record<string, unknown>;
      const rec = extractEncryptedRecord(row.agent_safety);
      if (rec && rec.phoneNumberId === cleanIncomingId && row.workspace_id && row.user_id) {
        const waConfig = recordToResolvedConfig(rec);
        workspaceWaCache.set(String(row.workspace_id), { record: rec, cachedAt: Date.now() });
        return {
          workspaceId: String(row.workspace_id),
          ownerUserId: String(row.user_id),
          agents: Array.isArray(row.agents) ? (row.agents as Record<string, unknown>[]) : [],
          safety:
            row.agent_safety && typeof row.agent_safety === 'object'
              ? (row.agent_safety as Record<string, unknown>)
              : {},
          waConfig,
        };
      }
    }
  }

  // 2) Fallback for shared platform default number (if configured in .env)
  const platform = getPlatformDefaultWhatsAppConfig();
  if (cleanIncomingId && platform.phoneNumberId && cleanIncomingId !== platform.phoneNumberId) {
    // Unknown phone_number_id not belonging to any workspace or platform default
    return null;
  }

  const fallbackRow =
    rows.find((r) => Boolean(((r as Record<string, unknown>).agent_safety as Record<string, unknown> | null)?.whatsappAutoReplyEnabled)) ||
    rows.find((r) => Boolean(((r as Record<string, unknown>).agent_safety as Record<string, unknown> | null)?.whatsappInboundCallsEnabled)) ||
    rows[0];

  const row = fallbackRow as Record<string, unknown> | undefined;
  if (!row?.workspace_id || !row?.user_id) return null;

  return {
    workspaceId: String(row.workspace_id),
    ownerUserId: String(row.user_id),
    agents: Array.isArray(row.agents) ? (row.agents as Record<string, unknown>[]) : [],
    safety:
      row.agent_safety && typeof row.agent_safety === 'object'
        ? (row.agent_safety as Record<string, unknown>)
        : {},
    waConfig: platform,
  };
}

/**
 * Resolves the workspace owning a WhatsApp Business display phone number when an inbound
 * WhatsApp voice call arrives via SignalWire (`to: whatsapp:+...`).
 */
export async function resolveWorkspaceByWhatsAppDisplayPhone(
  displayPhone?: string,
): Promise<{ workspaceId?: string; ownerUserId?: string }> {
  if (!isSupabaseServerConfigured()) return {};
  const digits = String(displayPhone || '').replace(/\D/g, '');
  try {
    const db = getSupabaseServiceClient() || getSupabaseAdmin();
    const { data: rows } = await db
      .from('user_agent_settings')
      .select('workspace_id, user_id, agent_safety, updated_at')
      .order('updated_at', { ascending: false })
      .limit(200);
    if (!Array.isArray(rows) || rows.length === 0) return {};

    if (digits.length >= 7) {
      for (const rawRow of rows) {
        const row = rawRow as Record<string, unknown>;
        const rec = extractEncryptedRecord(row.agent_safety);
        if (rec) {
          const recDigits = rec.displayPhone.replace(/\D/g, '');
          if (
            recDigits &&
            (recDigits === digits || recDigits.endsWith(digits) || digits.endsWith(recDigits))
          ) {
            return {
              workspaceId: String(row.workspace_id || ''),
              ownerUserId: String(row.user_id || ''),
            };
          }
        }
      }
    }

    // Fallback to the active workspace listening for inbound WhatsApp calls
    const listening = rows.find((r) =>
      Boolean(
        ((r as Record<string, unknown>).agent_safety as Record<string, unknown> | null)
          ?.whatsappInboundCallsEnabled,
      ),
    ) as Record<string, unknown> | undefined;
    if (listening?.workspace_id && listening?.user_id) {
      return {
        workspaceId: String(listening.workspace_id),
        ownerUserId: String(listening.user_id),
      };
    }
  } catch {
    // ignore transient lookup failures
  }
  return {};
}

export async function validateMetaPhoneNumberCredentials(params: {
  phoneNumberId: string;
  accessToken: string;
}): Promise<{ displayPhone: string; verifiedName: string }> {
  const phoneNumberId = params.phoneNumberId.trim();
  const accessToken = params.accessToken.trim();
  if (!isValidMetaNumericId(phoneNumberId)) {
    throw new Error('Phone Number ID must be a valid numeric Meta ID (5–30 digits).');
  }
  if (accessToken.length < 20) {
    throw new Error('Enter a valid Meta WhatsApp Cloud API access token.');
  }

  const resp = await fetch(
    `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(
      `Meta rejected these WhatsApp credentials (${resp.status}): ${errText.slice(0, 180)}`,
    );
  }
  const data = (await resp.json()) as {
    display_phone_number?: string;
    verified_name?: string;
  };
  return {
    displayPhone: String(data.display_phone_number || '').trim(),
    verifiedName: String(data.verified_name || '').trim(),
  };
}

export async function exchangeMetaEmbeddedSignupCode(params: {
  code: string;
  phoneNumberId?: string;
  wabaId?: string;
}): Promise<{
  accessToken: string;
  phoneNumberId: string;
  wabaId: string;
  displayPhone: string;
  verifiedName: string;
}> {
  const embedded = getMetaEmbeddedSignupConfig();
  const appSecret = (process.env.WHATSAPP_APP_SECRET || '').trim();
  if (!embedded.enabled || !appSecret) {
    throw new Error(
      'Meta Embedded Signup is not configured on the server yet. Set META_APP_ID, META_EMBEDDED_SIGNUP_CONFIG_ID, and WHATSAPP_APP_SECRET.',
    );
  }
  const code = params.code.trim();
  if (!code || code.length > 2048) {
    throw new Error('Missing Meta authorization code from Embedded Signup.');
  }

  // 1) Exchange authorization code for business access token server-side
  const tokenUrl = new URL('https://graph.facebook.com/v21.0/oauth/access_token');
  tokenUrl.searchParams.set('client_id', embedded.appId);
  tokenUrl.searchParams.set('client_secret', appSecret);
  tokenUrl.searchParams.set('code', code);

  const tokenResp = await fetch(tokenUrl.toString(), {
    signal: AbortSignal.timeout(12_000),
  });
  if (!tokenResp.ok) {
    const errText = await tokenResp.text().catch(() => '');
    throw new Error(`Could not exchange Meta signup code (${tokenResp.status}): ${errText.slice(0, 180)}`);
  }
  const tokenJson = (await tokenResp.json()) as { access_token?: string };
  const accessToken = String(tokenJson.access_token || '').trim();
  if (!accessToken) {
    throw new Error('Meta did not return an access token for this WhatsApp Business Account.');
  }

  let wabaId = String(params.wabaId || '').trim();
  let phoneNumberId = String(params.phoneNumberId || '').trim();
  let displayPhone = '';
  let verifiedName = '';

  // 2) Subscribe customer WABA to Relaytone's app webhook (messages & calls)
  if (wabaId && isValidMetaNumericId(wabaId)) {
    await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(wabaId)}/subscribed_apps`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10_000),
      },
    ).catch(() => {});

    // Discover phoneNumberId automatically if Meta popup omitted it
    if (!phoneNumberId) {
      const numsResp = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (numsResp.ok) {
        const numsJson = (await numsResp.json()) as {
          data?: Array<{ id?: string; display_phone_number?: string; verified_name?: string }>;
        };
        const first = numsJson.data?.[0];
        if (first?.id) {
          phoneNumberId = String(first.id).trim();
          displayPhone = String(first.display_phone_number || '').trim();
          verifiedName = String(first.verified_name || '').trim();
        }
      }
    }
  }

  if (!phoneNumberId || !isValidMetaNumericId(phoneNumberId)) {
    throw new Error(
      'Meta signup succeeded, but no WhatsApp Phone Number ID was returned. Please select a phone number inside the Meta popup and try again.',
    );
  }

  // 3) Fetch display number & verified business name
  if (!displayPhone) {
    const info = await validateMetaPhoneNumberCredentials({ phoneNumberId, accessToken });
    displayPhone = info.displayPhone;
    verifiedName = info.verifiedName;
  }

  return {
    accessToken,
    phoneNumberId,
    wabaId,
    displayPhone,
    verifiedName,
  };
}
