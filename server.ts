import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Modality, ThinkingLevel, Type, type LiveServerMessage } from '@google/genai';
import WebSocket, { WebSocketServer } from 'ws';
import {
  applyMulawEdgeFade,
  attenuateMulaw,
  convertUploadedMediaToWav24k,
  isMulawBufferSilent,
  mulawBufferToWav,
  mulawToPcm16Buffer,
  pcm16BufferToWav,
  pcm16ToMulaw,
  pcm24kChunkToMulaw8k,
  TwilioStreamPacer,
  wavOrPcmToMulaw8k,
} from './serverAudio.ts';
import { convertAudioToOggOpus, extensionFromAudioMime } from './serverWhatsAppAudio.ts';
import {
  deleteWorkspaceWhatsAppConnection,
  encryptWaAccessToken,
  exchangeMetaEmbeddedSignupCode,
  getMetaEmbeddedSignupConfig,
  getPlatformDefaultWhatsAppConfig,
  getWorkspaceWhatsAppConfig,
  isValidMetaNumericId,
  maskTokenHint,
  resolveWebhookWorkspaceRoute,
  resolveWorkspaceByWhatsAppDisplayPhone,
  saveWorkspaceWhatsAppConnection,
  validateMetaPhoneNumberCredentials,
  type ResolvedWhatsAppConfig,
} from './serverWhatsAppAccounts.ts';
import { encodeWhatsAppRichBody } from './src/utils/whatsappVoiceNote.ts';
import {
  checkSupabaseMigrations,
  getSupabaseAdmin,
  getSupabaseServiceClient,
  getSupabaseUserClient,
  isSupabaseServerConfigured,
  runWithSupabaseAccessToken,
  verifySupabaseToken,
  type VerifiedSupabaseUser,
} from './serverSupabase.ts';
import {
  applySecurityHeaders,
  blockSensitivePaths,
  checkWorkspaceSubdomainAccess,
  createRateLimiter,
  DEFAULT_PUBLIC_BASE_URL,
  enforceAllowedHostname,
  enforceSameOriginOnMutations,
  getEffectiveRequestHostname,
  getHostPortalContext,
  globalErrorHandler,
  isAllowedHostname,
  isAllowedPublicBaseUrl,
  isBlockedLegacyHost,
  isStrictlyAllowlistedProdHostname,
  loadUserWorkspaceContext,
  rejectDisallowedMethods,
  requireWorkspaceAccess,
  safeCompareSecret,
  sanitizeRequestInputs,
  signMediaStreamToken,
  stripFingerprintingHeaders,
  validateOutboundWorkerUrl,
  verifyCarrierWebhookSignature,
  verifyMediaStreamToken,
  verifyTelnyxWebhookSignature,
  verifyUserOwnsCall,
  verifyWebSocketUpgradeSecurity,
  type AuthedWorkspaceRequest,
} from './serverSecurity.ts';
import { registerSupabaseDataRoutes } from './serverDataRoutes.ts';
import {
  buildPortalUrl,
  extractPortalSlugFromRequest,
  getPortalBaseDomain,
  getSafeRequestOrigin,
  sanitizeAccentColor,
  validateSubdomainSlug,
} from './serverBranding.ts';
import {
  createSignedVoiceUrl,
  extFromMimeType,
  normalizeVoiceSampleMime,
} from './serverVoiceVerify.ts';
import {
  calculateCallIncrementalCostCents,
  calculateSmsCostCents,
  computeMaxCallSecondsForBalance,
  computeSignalWireNumberPriceCents,
  debitUserWallet,
  ensureAndLoadUserWallet,
  fetchCarrierCallBillingSnapshot,
  findNumberOwnerByPhone,
  formatCentsUsd,
  getCallRateCentsPerMin,
  refundUserWallet,
  resolveUserOwnedNumber,
  type WalletDebitResult,
} from './serverBilling.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || '',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || '',
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const liveAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || '',
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

type VerifiedUser = VerifiedSupabaseUser;

interface AuthedRequest extends Request {
  user?: VerifiedUser;
  accessToken?: string;
}

interface AudioClip {
  buffer: Buffer;
  mimeType: string;
  mulawBuffer?: Buffer;
  createdAt: number;
}

const clipStore = new Map<string, AudioClip>();
const CLIP_TTL_MS = 15 * 60 * 1000;

function pruneClips() {
  const now = Date.now();
  for (const [id, clip] of clipStore.entries()) {
    if (now - clip.createdAt > CLIP_TTL_MS) {
      clipStore.delete(id);
    }
  }
}

function storeClip(buffer: Buffer, mimeType: string, mulawBuffer?: Buffer): string {
  pruneClips();
  const clipId = crypto.randomBytes(12).toString('hex');
  clipStore.set(clipId, { buffer, mimeType, mulawBuffer, createdAt: Date.now() });
  return clipId;
}

interface InboundSmsEvent {
  id: string;
  fromPhone: string;
  toPhone: string;
  body: string;
  provider: string;
  providerMessageId: string;
  receivedAt: string;
}

interface IncomingCallEvent {
  id: string;
  providerCallId: string;
  fromPhone: string;
  toPhone: string;
  provider: 'telnyx' | 'twilio' | 'signalwire' | 'local-preview';
  channel?: 'pstn' | 'whatsapp';
  receivedAt: string;
}

interface CallStatusEvent {
  providerCallId: string;
  status: 'ringing' | 'active' | 'completed' | 'failed';
  rawStatus?: string;
  provider?: string;
  carrierRinging?: boolean;
  answeredAt?: number;
  sipCode?: string;
  failureReason?: string;
  failureKind?: 'busy' | 'unreachable' | 'no-answer' | 'canceled' | 'failed';
}

interface PendingClipRef {
  clipId: string;
  metaToken?: string;
}

interface LiveCallRecord {
  status: 'ringing' | 'active' | 'completed' | 'failed';
  provider: 'telnyx' | 'twilio' | 'signalwire' | 'local-preview';
  channel?: 'pstn' | 'whatsapp';
  direction: 'inbound' | 'outbound';
  fromPhone: string;
  toPhone: string;
  workspaceId?: string;
  ownerUserId?: string;
  callLogId?: string;
  pendingClipIds: string[];
  pendingClipTokens?: Record<string, string>;
  pendingDtmfDigits?: string;
  pendingOpeningAudioUrl?: string;
  pendingOpeningClipId?: string;
  pendingOpeningMetaToken?: string;
  twimlStarted?: boolean;
  telnyxStreamRequestedAt?: number;
  retryTimer?: ReturnType<typeof setTimeout> | null;
  retryBaseUrl?: string;
  retryCount?: number;
  notFoundRetryCount?: number;
  notFoundPollCount?: number;
  initiatedAt?: number;
  answeredAt?: number;
  carrierRingingConfirmed?: boolean;
  lastRawStatus?: string;
  lastSipCode?: string;
  lastFailureReason?: string;
  lastFailureKind?: 'busy' | 'unreachable' | 'no-answer' | 'canceled' | 'failed';
  lastFailureDetail?: string;
  declined?: boolean;
  voiceMode?: 'cloned-live' | 'scripted-tts';
  billingAccessToken?: string;
  billingStartedAt?: number;
  lastBilledAt?: number;
  totalBilledCents?: number;
  billingFinalized?: boolean;
  billingTimer?: ReturnType<typeof setInterval> | null;
  inboundAgentChecked?: boolean;
  inboundAgentCandidate?: {
    agent: SanitizedAgentRuntimeConfig;
    routingMode: 'instant' | 'fallback_ring';
    fallbackRingSec: number;
  } | null;
  inboundAgentAutoAnswered?: boolean;
  pendingTransferPhone?: string;
  agentTransferred?: boolean;
  updatedAt: number;
}

function queuePendingClip(rec: LiveCallRecord, clipId: string, metaToken?: string) {
  if (!clipId) return;
  if (!rec.pendingClipIds.includes(clipId)) {
    rec.pendingClipIds.push(clipId);
  }
  if (metaToken) {
    rec.pendingClipTokens = rec.pendingClipTokens || {};
    rec.pendingClipTokens[clipId] = metaToken;
  }
}

function shiftPendingClip(rec: LiveCallRecord): PendingClipRef | null {
  const clipId = rec.pendingClipIds.shift();
  if (!clipId) return null;
  const metaToken = rec.pendingClipTokens?.[clipId];
  if (rec.pendingClipTokens) {
    delete rec.pendingClipTokens[clipId];
  }
  return { clipId, metaToken };
}

function queuePendingDtmf(rec: LiveCallRecord, digits: string) {
  if (!digits) return;
  rec.pendingDtmfDigits = `${rec.pendingDtmfDigits || ''}${digits}`.slice(-32);
  rec.updatedAt = Date.now();
}

function consumePendingDtmf(rec?: LiveCallRecord): string {
  if (!rec?.pendingDtmfDigits) return '';
  const d = rec.pendingDtmfDigits;
  rec.pendingDtmfDigits = '';
  return d;
}

function clearPendingRetry(rec?: LiveCallRecord) {
  if (!rec) return;
  if (rec.retryTimer) {
    clearTimeout(rec.retryTimer);
    rec.retryTimer = null;
  }
  if (rec.billingTimer) {
    clearInterval(rec.billingTimer);
    rec.billingTimer = null;
  }
  rec.retryCount = 0;
  rec.notFoundRetryCount = 0;
}

const liveCallStore = new Map<string, LiveCallRecord>();

function pruneLiveCalls() {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, rec] of liveCallStore.entries()) {
    if (rec.updatedAt < cutoff) {
      clearPendingRetry(rec);
      liveCallStore.delete(id);
    }
  }
}

const sseClients = new Set<{ res: Response; workspaceId: string; userId: string }>();

function broadcastInboundSms(event: InboundSmsEvent, workspaceId?: string, ownerUserId?: string) {
  if (!workspaceId || !ownerUserId) return;
  const payload = `event: sms\ndata: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    if (client.workspaceId !== workspaceId || client.userId !== ownerUserId) continue;
    try {
      client.res.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastIncomingCall(event: IncomingCallEvent, workspaceId?: string, ownerUserId?: string) {
  if (!workspaceId || !ownerUserId) return;
  const payload = `event: incoming_call\ndata: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    if (client.workspaceId !== workspaceId || client.userId !== ownerUserId) continue;
    try {
      client.res.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastCallStatus(event: CallStatusEvent, workspaceId?: string, ownerUserId?: string) {
  if (!workspaceId || !ownerUserId) return;
  const payload = `event: call_status\ndata: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    if (client.workspaceId !== workspaceId || client.userId !== ownerUserId) continue;
    try {
      client.res.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastWalletEvent(
  event: {
    kind: 'low_balance' | 'zero_balance' | 'topup_completed' | 'wallet_update';
    balanceCents: number;
    balanceUsd: number;
    lowBalanceThresholdCents: number;
    lowBalance: boolean;
    exhausted: boolean;
    message?: string;
    providerCallId?: string;
  },
  workspaceId?: string,
  userId?: string,
) {
  if (!workspaceId || !userId) return;
  const payload = `event: wallet\ndata: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    if (client.workspaceId !== workspaceId || client.userId !== userId) continue;
    try {
      client.res.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function emitWalletDebitAlert(
  debit: WalletDebitResult,
  workspaceId?: string,
  userId?: string,
  providerCallId?: string,
) {
  const kind = debit.exhausted
    ? 'zero_balance'
    : debit.justTriggeredLowAlert || debit.lowBalance
      ? 'low_balance'
      : 'wallet_update';
  const message = debit.exhausted
    ? 'Your balance reached $0.00. Active calls and outbound usage have been paused until you top up.'
    : debit.lowBalance
      ? `Low balance alert: ${formatCentsUsd(debit.balanceCents)} remaining (threshold ${formatCentsUsd(debit.lowBalanceThresholdCents)}). Please request a top-up soon.`
      : undefined;
  broadcastWalletEvent(
    {
      kind,
      balanceCents: debit.balanceCents,
      balanceUsd: debit.balanceUsd,
      lowBalanceThresholdCents: debit.lowBalanceThresholdCents,
      lowBalance: debit.lowBalance,
      exhausted: debit.exhausted,
      message,
      providerCallId,
    },
    workspaceId,
    userId,
  );
}

const CALL_STATUS_RANK: Record<LiveCallRecord['status'], number> = {
  ringing: 1,
  active: 2,
  completed: 3,
  failed: 3,
};

function canAdvanceCallStatus(
  current: LiveCallRecord['status'],
  next: LiveCallRecord['status'],
): boolean {
  return CALL_STATUS_RANK[next] >= CALL_STATUS_RANK[current];
}

function classifyCarrierOutcome(params: {
  rawStatus?: string;
  sipCode?: string;
  errorCode?: string;
  detail?: string;
}): {
  failureKind?: 'busy' | 'unreachable' | 'no-answer' | 'canceled' | 'failed';
  failureReason?: string;
} {
  const raw = (params.rawStatus || '').toLowerCase();
  const sip = (params.sipCode || '').trim();
  const detail = (params.detail || '').toLowerCase();

  if (sip === '486' || sip === '600' || raw === 'busy' || detail.includes('user_busy')) {
    return { failureKind: 'busy', failureReason: 'Line is busy — recipient is on another call.' };
  }
  if (sip === '603' || detail.includes('call_rejected') || detail.includes('declined')) {
    return { failureKind: 'busy', failureReason: 'Call was declined by the recipient.' };
  }
  if (
    sip === '404' ||
    sip === '484' ||
    sip === '410' ||
    sip === '604' ||
    detail.includes('unallocated') ||
    detail.includes('invalid_number') ||
    detail.includes('not found') ||
    detail.includes('does not exist')
  ) {
    return {
      failureKind: 'unreachable',
      failureReason: 'Number is unreachable or does not exist. Check the digits and country code.',
    };
  }
  if (sip === '480' || detail.includes('temporarily unavailable') || detail.includes('no_user_response')) {
    return {
      failureKind: 'unreachable',
      failureReason: 'Phone is switched off, out of coverage, or temporarily unreachable.',
    };
  }
  if (sip === '403' || sip === '503' || sip === '500' || sip === '502' || sip === '504' || detail.includes('forbidden')) {
    return {
      failureKind: 'unreachable',
      failureReason: `Call could not go through — carrier route rejected or unavailable${sip ? ` (SIP ${sip})` : ''}.`,
    };
  }
  if (raw === 'no-answer' || sip === '408' || detail.includes('no_answer')) {
    return { failureKind: 'no-answer', failureReason: 'No answer — the recipient did not pick up.' };
  }
  if (raw === 'canceled') {
    return { failureKind: 'canceled', failureReason: 'Call was canceled before answer.' };
  }
  if (raw === 'failed' || detail.includes('failed')) {
    return {
      failureKind: 'unreachable',
      failureReason: params.detail
        ? `Call failed to connect (${params.detail}).`
        : 'Call failed to connect — number may be invalid or unreachable.',
    };
  }
  return {};
}

function closeTrackedMediaStream(providerCallId: string): void {
  const activeStream = twilioLiveStreams.get(providerCallId);
  if (!activeStream) return;
  twilioLiveStreams.delete(providerCallId);
  try {
    activeStream.pacer.stop();
  } catch {
    // ignore
  }
  try {
    activeStream.ws.close();
  } catch {
    // ignore
  }
}

async function forceTerminateProviderCall(providerCallId: string, rec?: LiveCallRecord) {
  if (!providerCallId || providerCallId === 'local') return;
  try {
    closeTrackedMediaStream(providerCallId);
    const laml = getLamlCallConfig(providerCallId);
    if (
      (rec?.provider === 'twilio' || rec?.provider === 'signalwire' || providerCallId.startsWith('CA')) &&
      laml
    ) {
      await fetch(`${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`, {
        method: 'POST',
        headers: {
          Authorization: laml.authHeader,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ Status: 'completed' }),
      }).catch(() => {});
    } else if ((rec?.provider === 'telnyx' || (!rec && !laml)) && process.env.TELNYX_API_KEY) {
      await fetch(
        `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/hangup`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
            'Content-Type': 'application/json',
          },
        },
      ).catch(() => {});
    }
  } catch {
    // non-fatal forced hangup
  }
}

function markCallAnswered(rec: LiveCallRecord): number {
  const now = Date.now();
  if (!rec.answeredAt) {
    rec.answeredAt = now;
  }
  if (canAdvanceCallStatus(rec.status, 'active')) {
    rec.status = 'active';
  }
  rec.updatedAt = now;
  return rec.answeredAt;
}

function startCallBillingMeter(providerCallId: string) {
  const rec = liveCallStore.get(providerCallId);
  if (!rec || !rec.workspaceId || !rec.ownerUserId || rec.provider === 'local-preview') return;
  if (rec.billingTimer || rec.billingFinalized) return;
  // Strict carrier-grade rule: NEVER meter or deduct balance before the recipient actually picks up
  if (!rec.answeredAt || rec.status !== 'active') return;

  const anchor = rec.answeredAt;
  rec.billingStartedAt = anchor;
  rec.lastBilledAt = rec.lastBilledAt || anchor;
  rec.totalBilledCents = rec.totalBilledCents || 0;

  rec.billingTimer = setInterval(() => {
    void (async () => {
      const current = liveCallStore.get(providerCallId);
      if (
        !current ||
        !current.answeredAt ||
        current.billingFinalized ||
        current.status !== 'active'
      ) {
        if (current?.billingTimer) {
          clearInterval(current.billingTimer);
          current.billingTimer = null;
        }
        return;
      }

      const tickNow = Date.now();
      const deltaSec = Math.floor((tickNow - (current.lastBilledAt || current.answeredAt)) / 1000);
      if (deltaSec < 1) return;
      current.lastBilledAt = tickNow;
      const incCost = calculateCallIncrementalCostCents(
        deltaSec,
        current.voiceMode || 'cloned-live',
      );
      if (incCost <= 0) return;

      const debit = await debitUserWallet({
        workspaceId: current.workspaceId!,
        userId: current.ownerUserId!,
        amountCents: incCost,
        eventType: 'call',
        provider: current.provider,
        referenceId: providerCallId,
        description: `Live call usage (${deltaSec}s) with ${current.toPhone || current.fromPhone}`,
        metadata: { durationDeltaSec: deltaSec, voiceMode: current.voiceMode || 'cloned-live' },
        allowPartialClamp: true,
        explicitAccessToken: current.billingAccessToken,
      });

      if (debit.ok) {
        current.totalBilledCents = (current.totalBilledCents || 0) + debit.debitedCents;
        const totalElapsedSec = Math.max(
          1,
          Math.round((tickNow - current.answeredAt) / 1000),
        );
        void persistCallStatusToDb(
          providerCallId,
          'active',
          totalElapsedSec,
          current.totalBilledCents,
          current.billingAccessToken,
        );
        emitWalletDebitAlert(debit, current.workspaceId, current.ownerUserId, providerCallId);

        if (debit.exhausted) {
          console.info(
            `[Billing Cutoff] User ${current.ownerUserId} reached $0.00 during call ${providerCallId}; hanging up immediately.`,
          );
          current.status = 'completed';
          current.lastRawStatus = 'balance_exhausted';
          current.billingFinalized = true;
          if (current.billingTimer) {
            clearInterval(current.billingTimer);
            current.billingTimer = null;
          }
          await forceTerminateProviderCall(providerCallId, current);
          void persistCallStatusToDb(
            providerCallId,
            'completed',
            totalElapsedSec,
            current.totalBilledCents,
            current.billingAccessToken,
          );
          broadcastCallStatus(
            {
              providerCallId,
              status: 'completed',
              rawStatus: 'Balance exhausted ($0.00) — call ended automatically',
              provider: current.provider,
            },
            current.workspaceId,
            current.ownerUserId,
          );
        }
      }
    })();
  }, 10_000);
}

async function finalizeCallBilling(providerCallId: string, reportedDurationSec?: number) {
  const rec = liveCallStore.get(providerCallId);
  if (!rec || rec.billingFinalized || !rec.workspaceId || !rec.ownerUserId || rec.provider === 'local-preview') {
    return;
  }
  rec.billingFinalized = true;
  if (rec.billingTimer) {
    clearInterval(rec.billingTimer);
    rec.billingTimer = null;
  }

  // Hard Zero-Charge Guarantee: if the call was NEVER answered (ended during connecting/ringing),
  // NEVER deduct from the user's wallet and persist 0s / $0.00.
  if (!rec.answeredAt) {
    rec.totalBilledCents = 0;
    const finalStatus = rec.status === 'failed' ? 'failed' : 'completed';
    void persistCallStatusToDb(
      providerCallId,
      finalStatus,
      0,
      0,
      rec.billingAccessToken,
    );
    return;
  }

  const now = Date.now();
  const answeredElapsedSec = Math.max(1, Math.round((now - rec.answeredAt) / 1000));

  // Query carrier API for actual call price & duration when available,
  // but clamp duration to answeredElapsedSec + 2s so pre-answer ringing time is NEVER billed.
  let carrierPriceUsd: number | undefined;
  let carrierDurationSec: number | undefined;
  if (rec.provider === 'twilio' || rec.provider === 'signalwire') {
    const laml = getLamlCallConfig(providerCallId);
    const snap = await fetchCarrierCallBillingSnapshot({
      provider: rec.provider,
      providerCallId,
      lamlAccountsBaseUrl: laml?.accountsBaseUrl,
      lamlAuthHeader: laml?.authHeader,
    });
    if (snap?.durationSec && snap.durationSec > 0) {
      carrierDurationSec = Math.min(Math.round(snap.durationSec), answeredElapsedSec + 2);
    }
    if (snap?.priceUsd && snap.priceUsd > 0) {
      carrierPriceUsd = snap.priceUsd;
    }
  }

  const safeReportedDur =
    typeof reportedDurationSec === 'number' && Number.isFinite(reportedDurationSec) && reportedDurationSec > 0
      ? Math.min(Math.round(reportedDurationSec), answeredElapsedSec + 2)
      : 0;
  const totalDur = Math.max(1, carrierDurationSec || safeReportedDur || answeredElapsedSec);

  const finalExpectedTotalCents = calculateCallIncrementalCostCents(
    totalDur,
    rec.voiceMode || 'cloned-live',
    carrierPriceUsd,
  );
  const alreadyBilled = rec.totalBilledCents || 0;
  const remainingDeltaCents = Math.max(0, finalExpectedTotalCents - alreadyBilled);

  if (remainingDeltaCents > 0) {
    const debit = await debitUserWallet({
      workspaceId: rec.workspaceId,
      userId: rec.ownerUserId,
      amountCents: remainingDeltaCents,
      eventType: 'call',
      provider: rec.provider,
      referenceId: providerCallId,
      description: `Call completed (${totalDur}s) with ${rec.toPhone || rec.fromPhone}`,
      metadata: {
        totalDurationSec: totalDur,
        carrierPriceUsd: carrierPriceUsd ?? null,
        voiceMode: rec.voiceMode || 'cloned-live',
      },
      allowPartialClamp: true,
      explicitAccessToken: rec.billingAccessToken,
    });
    if (debit.ok) {
      rec.totalBilledCents = alreadyBilled + debit.debitedCents;
      emitWalletDebitAlert(debit, rec.workspaceId, rec.ownerUserId, providerCallId);
    }
  }

  void persistCallStatusToDb(
    providerCallId,
    rec.status === 'failed' ? 'failed' : 'completed',
    totalDur,
    rec.totalBilledCents || 0,
    rec.billingAccessToken,
  );
}

async function findWorkspaceIdByPhone(phone: string): Promise<string | undefined> {
  const owner = await findNumberOwnerByPhone(phone);
  return owner.workspaceId;
}

async function persistCallStatusToDb(
  providerCallId: string,
  status: string,
  durationSec?: number,
  estimatedCostCents?: number,
  explicitAccessToken?: string,
): Promise<void> {
  if (!providerCallId || !isSupabaseServerConfigured()) return;
  try {
    const admin = getSupabaseAdmin(explicitAccessToken);
    const patch: Record<string, unknown> = {
      status,
      updated_at: new Date().toISOString(),
    };
    if (typeof durationSec === 'number' && durationSec >= 0) {
      patch.duration_sec = Math.round(durationSec);
    }
    if (typeof estimatedCostCents === 'number' && estimatedCostCents >= 0) {
      patch.estimated_cost_cents = Number(estimatedCostCents.toFixed(3));
    }
    await admin.from('call_logs').update(patch).eq('provider_call_id', providerCallId);
  } catch {
    // non-fatal log update
  }
}

async function persistInboundSmsToDb(params: {
  workspaceId?: string;
  ownerUserId?: string;
  fromPhone: string;
  toPhone: string;
  body: string;
  provider: string;
  providerMessageId: string;
}): Promise<{ workspaceId?: string; ownerUserId?: string }> {
  if (!isSupabaseServerConfigured()) {
    return { workspaceId: params.workspaceId, ownerUserId: params.ownerUserId };
  }
  try {
    const resolved =
      params.workspaceId && params.ownerUserId
        ? { workspaceId: params.workspaceId, ownerUserId: params.ownerUserId }
        : await findNumberOwnerByPhone(params.toPhone);
    const wsId = params.workspaceId || resolved.workspaceId;
    const ownerUserId = params.ownerUserId || resolved.ownerUserId;
    if (!wsId) return {};
    const admin = getSupabaseAdmin();
    await admin.from('sms_messages').insert({
      workspace_id: wsId,
      owner_user_id: ownerUserId || null,
      from_phone: params.fromPhone,
      to_phone: params.toPhone,
      contact_phone: params.fromPhone,
      contact_name: params.fromPhone,
      direction: 'inbound',
      body: params.body.slice(0, 1600),
      status: 'received',
      provider: params.provider,
      provider_message_id: params.providerMessageId,
      cost_cents: 0,
      handled_by_uid: ownerUserId || null,
      handled_by_name: 'Inbound Webhook',
    });
    return { workspaceId: wsId, ownerUserId };
  } catch {
    return { workspaceId: params.workspaceId, ownerUserId: params.ownerUserId };
  }
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!isSupabaseServerConfigured()) {
    res.status(503).json({
      error: 'Authentication service is temporarily unavailable. Please try again shortly.',
    });
    return;
  }
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const token = authHeader.slice(7).trim();
  const user = await verifySupabaseToken(token);
  if (!user) {
    res.status(401).json({ error: 'Valid Supabase session required.' });
    return;
  }
  req.user = user;
  req.accessToken = token;
  runWithSupabaseAccessToken(token, () => {
    next();
  });
}

type TelephonyCarrier = 'telnyx' | 'twilio' | 'signalwire';

let selectedTelephonyOverride: TelephonyCarrier | null = (() => {
  const envPref = (process.env.TELEPHONY_PROVIDER || '').trim().toLowerCase();
  return envPref === 'telnyx' || envPref === 'twilio' || envPref === 'signalwire' ? envPref : null;
})();

function normalizeTelephonyProviderChoice(value: unknown): TelephonyCarrier | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase();
  return cleaned === 'telnyx' || cleaned === 'twilio' || cleaned === 'signalwire' ? cleaned : null;
}

function serverDisplayLabel(provider?: TelephonyCarrier | null): string {
  if (provider === 'telnyx') return 'Call Server 1';
  if (provider === 'twilio') return 'Call Server 2';
  if (provider === 'signalwire') return 'Call Server 3';
  return 'Call Server';
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getSignalWireConfig(): {
  configured: boolean;
  projectId: string;
  apiToken: string;
  spaceHost: string;
  fromNumber: string;
  missing: string[];
  isPersonalAccessToken: boolean;
  invalidSpaceHost: boolean;
  invalidProjectIdFormat: boolean;
} {
  let projectId = stripWrappingQuotes(process.env.SIGNALWIRE_PROJECT_ID || '');
  let apiToken = stripWrappingQuotes(process.env.SIGNALWIRE_API_TOKEN || '');
  // If user accidentally swapped Project ID (UUID) and API Token (PT.../swapi_...), auto-correct
  if (projectId && apiToken && !UUID_REGEX.test(projectId) && UUID_REGEX.test(apiToken)) {
    const tmp = projectId;
    projectId = apiToken;
    apiToken = tmp;
  }
  const rawSpace = stripWrappingQuotes(process.env.SIGNALWIRE_SPACE_URL || '');
  let spaceHost = rawSpace
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .toLowerCase();
  if (spaceHost && !spaceHost.includes('.')) {
    spaceHost = `${spaceHost}.signalwire.com`;
  }
  // Dedicated per-user numbers only: never expose or fall back to a shared default SignalWire number.
  const fromNumber = '';
  const missing: string[] = [];
  if (!projectId) missing.push('SIGNALWIRE_PROJECT_ID');
  if (!apiToken) missing.push('SIGNALWIRE_API_TOKEN');
  if (!spaceHost) missing.push('SIGNALWIRE_SPACE_URL');
  const isPersonalAccessToken = /^(swpat_|pat_)/i.test(apiToken);
  const invalidSpaceHost =
    spaceHost === 'app.signalwire.com' ||
    spaceHost === 'api.signalwire.com' ||
    spaceHost === 'signalwire.com';
  const invalidProjectIdFormat = Boolean(projectId) && !UUID_REGEX.test(projectId);
  return {
    configured: Boolean(
      projectId && apiToken && spaceHost && !invalidSpaceHost && !invalidProjectIdFormat,
    ),
    projectId,
    apiToken,
    spaceHost,
    fromNumber,
    missing,
    isPersonalAccessToken,
    invalidSpaceHost,
    invalidProjectIdFormat,
  };
}

function getRvcConfig(): {
  configured: boolean;
  wsUrl: string;
  apiKey: string;
  error?: string;
} {
  const raw = stripWrappingQuotes(process.env.SEED_VC_WS_URL || process.env.RVC_WS_URL || '');
  const apiKey = stripWrappingQuotes(process.env.SEED_VC_API_KEY || process.env.RVC_API_KEY || '');
  if (!raw) {
    return {
      configured: false,
      wsUrl: '',
      apiKey,
      error: 'SEED_VC_WS_URL / RVC_WS_URL is not configured on the server.',
    };
  }
  let normalized = raw;
  if (/^https:\/\//i.test(normalized)) {
    normalized = normalized.replace(/^https:\/\//i, 'wss://');
  } else if (/^http:\/\//i.test(normalized)) {
    normalized = normalized.replace(/^http:\/\//i, 'ws://');
  } else if (!/^wss?:\/\//i.test(normalized)) {
    normalized = `wss://${normalized}`;
  }
  const check = validateOutboundWorkerUrl(normalized, ['ws:', 'wss:']);
  if (!check.ok) {
    return {
      configured: false,
      wsUrl: '',
      apiKey,
      error: check.error || 'SEED_VC_WS_URL host is not allowed.',
    };
  }
  return { configured: true, wsUrl: check.url, apiKey };
}

function getDeepgramApiKey(): string {
  return stripWrappingQuotes(process.env.DEEPGRAM_API_KEY || '');
}

function getAssemblyAiApiKey(): string {
  return stripWrappingQuotes(process.env.ASSEMBLYAI_API_KEY || '');
}

async function diagnoseSignalWireAuthError(
  sw: ReturnType<typeof getSignalWireConfig>,
  rawErrText: string,
  capability: 'voice' | 'sms',
): Promise<string> {
  if (sw.invalidSpaceHost) {
    return 'Call Server connection host is misconfigured. Please contact your administrator.';
  }
  if (sw.isPersonalAccessToken) {
    return 'Call Server API credentials are not authorized for Voice, Calling, Messaging, and Numbers.';
  }
  if (sw.invalidProjectIdFormat) {
    return 'Call Server project configuration is invalid. Please contact your administrator.';
  }

  const authHeader = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;
  try {
    const acctResp = await fetch(
      `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}.json`,
      {
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (acctResp.ok) {
      return `Call Server connected, but rejected ${capability === 'voice' ? 'outbound calling' : 'SMS messaging'}. Verify calling and messaging permissions are enabled.`;
    }
    if (acctResp.status === 404) {
      return 'Call Server responded, but the configured account was not found (404).';
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'network error';
    return `Could not reach Call Server: ${msg}.`;
  }

  const detail = rawErrText.trim() || 'Unauthorized';
  return `Call Server rejected the credentials (${detail}). Please contact your administrator.`;
}

interface LamlCallConfig {
  provider: 'twilio' | 'signalwire';
  label: 'Call Server 2' | 'Call Server 3';
  accountId: string;
  authToken: string;
  authHeader: string;
  accountsBaseUrl: string;
  fromNumber: string;
}

function getLamlCallConfig(callSid?: string): LamlCallConfig | null {
  const rec = callSid ? liveCallStore.get(callSid) : undefined;
  if (rec?.provider === 'telnyx' || (callSid && /^(v\d+:|call_)/i.test(callSid))) {
    return null;
  }

  const twSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const twToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const sw = getSignalWireConfig();

  const isTwilioSid = Boolean(callSid && callSid.startsWith('CA'));
  const isUuidSid = Boolean(callSid && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(callSid));

  const preferSignalWire =
    rec?.provider === 'signalwire' ||
    (isUuidSid && Boolean(sw.projectId && sw.apiToken && sw.spaceHost)) ||
    (!callSid && selectedTelephonyOverride === 'signalwire' && Boolean(sw.projectId && sw.apiToken && sw.spaceHost));

  if (preferSignalWire && sw.projectId && sw.apiToken && sw.spaceHost) {
    return {
      provider: 'signalwire',
      label: 'Call Server 3',
      accountId: sw.projectId,
      authToken: sw.apiToken,
      authHeader: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
      accountsBaseUrl: `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}`,
      fromNumber: '',
    };
  }

  const preferTwilio =
    rec?.provider === 'twilio' ||
    isTwilioSid ||
    (!rec && !callSid && selectedTelephonyOverride === 'twilio');

  if (preferTwilio && twSid && twToken) {
    return {
      provider: 'twilio',
      label: 'Call Server 2',
      accountId: twSid,
      authToken: twToken,
      authHeader: `Basic ${Buffer.from(`${twSid}:${twToken}`).toString('base64')}`,
      accountsBaseUrl: `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twSid)}`,
      fromNumber: process.env.TWILIO_FROM_NUMBER || '',
    };
  }

  if (!rec && !callSid) {
    if (twSid && twToken) {
      return {
        provider: 'twilio',
        label: 'Call Server 2',
        accountId: twSid,
        authToken: twToken,
        authHeader: `Basic ${Buffer.from(`${twSid}:${twToken}`).toString('base64')}`,
        accountsBaseUrl: `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twSid)}`,
        fromNumber: process.env.TWILIO_FROM_NUMBER || '',
      };
    }
    if (sw.projectId && sw.apiToken && sw.spaceHost) {
      return {
        provider: 'signalwire',
        label: 'Call Server 3',
        accountId: sw.projectId,
        authToken: sw.apiToken,
        authHeader: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
        accountsBaseUrl: `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}`,
        fromNumber: '',
      };
    }
  }

  return null;
}

const carrierOwnedNumbersCache = new Map<
  TelephonyCarrier,
  { numbers: string[]; expiresAt: number }
>();

async function fetchCarrierOwnedNumbersList(carrier: TelephonyCarrier): Promise<string[]> {
  const cached = carrierOwnedNumbersCache.get(carrier);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.numbers;
  }
  const found = new Set<string>();
  try {
    if (carrier === 'telnyx') {
      const apiKey = (process.env.TELNYX_API_KEY || '').trim();
      const envFrom = toE164Phone(process.env.TELNYX_FROM_NUMBER || '');
      if (envFrom) found.add(envFrom);
      if (apiKey) {
        const resp = await fetch('https://api.telnyx.com/v2/phone_numbers?page[size]=50', {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(3500),
        });
        if (resp.ok) {
          const json = (await resp.json()) as { data?: Array<{ phone_number?: string }> };
          for (const n of json.data || []) {
            const e164 = toE164Phone(n.phone_number || '');
            if (e164) found.add(e164);
          }
        }
      }
    } else if (carrier === 'twilio') {
      const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
      const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
      const envFrom = toE164Phone(process.env.TWILIO_FROM_NUMBER || '');
      if (envFrom) found.add(envFrom);
      if (sid && token) {
        const resp = await fetch(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/IncomingPhoneNumbers.json?PageSize=50`,
          {
            headers: {
              Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
            },
            signal: AbortSignal.timeout(3500),
          },
        );
        if (resp.ok) {
          const json = (await resp.json()) as {
            incoming_phone_numbers?: Array<{ phone_number?: string }>;
          };
          for (const n of json.incoming_phone_numbers || []) {
            const e164 = toE164Phone(n.phone_number || '');
            if (e164) found.add(e164);
          }
        }
      }
    } else if (carrier === 'signalwire') {
      const sw = getSignalWireConfig();
      const envFrom = toE164Phone(sw.fromNumber || '');
      if (envFrom) found.add(envFrom);
      if (sw.projectId && sw.apiToken && sw.spaceHost) {
        const authHeader = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;
        const [lamlResp, relayResp] = await Promise.all([
          fetch(
            `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/IncomingPhoneNumbers.json?PageSize=50`,
            { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(3500) },
          ).catch(() => null),
          fetch(`https://${sw.spaceHost}/api/relay/rest/phone_numbers?page_size=50`, {
            headers: { Authorization: authHeader, Accept: 'application/json' },
            signal: AbortSignal.timeout(3500),
          }).catch(() => null),
        ]);
        if (lamlResp?.ok) {
          const json = (await lamlResp.json()) as {
            incoming_phone_numbers?: Array<{ phone_number?: string }>;
          };
          for (const n of json.incoming_phone_numbers || []) {
            const e164 = toE164Phone(n.phone_number || '');
            if (e164) found.add(e164);
          }
        }
        if (relayResp?.ok) {
          const json = (await relayResp.json()) as { data?: Array<{ number?: string }> };
          for (const n of json.data || []) {
            const e164 = toE164Phone(n.number || '');
            if (e164) found.add(e164);
          }
        }
      }
    }
  } catch {
    // non-fatal carrier number lookup failure
  }
  const numbers = Array.from(found);
  carrierOwnedNumbersCache.set(carrier, { numbers, expiresAt: Date.now() + 60_000 });
  return numbers;
}

async function resolveCarrierFromNumber(
  carrier: TelephonyCarrier,
  requestedFromE164: string,
): Promise<string> {
  // Call Server 3 (SignalWire) strictly requires a user's own purchased number —
  // never fall back to a shared env default or another user's number in the SignalWire project.
  if (carrier === 'signalwire') {
    return requestedFromE164 || '';
  }

  const envFrom =
    carrier === 'telnyx'
      ? toE164Phone(process.env.TELNYX_FROM_NUMBER || '')
      : toE164Phone(process.env.TWILIO_FROM_NUMBER || '');

  if (requestedFromE164 && envFrom && requestedFromE164 === envFrom) {
    return requestedFromE164;
  }

  const ownedOnTarget = await fetchCarrierOwnedNumbersList(carrier);
  if (requestedFromE164 && ownedOnTarget.includes(requestedFromE164)) {
    return requestedFromE164;
  }

  if (envFrom || ownedOnTarget.length > 0) {
    return envFrom || ownedOnTarget[0] || '';
  }

  return requestedFromE164 || '';
}

interface TelnyxConnectionLookup {
  connectionId: string;
  source: 'secret' | 'auto' | 'missing';
  appName: string;
  outboundProfileId: string;
  phoneNumberId: string;
  phoneNumberAssignedConnectionId: string;
  callControlAppCount: number;
  errorMessage: string;
  checkedAt: number;
}

let cachedTelnyxConnection: TelnyxConnectionLookup | null = null;

function getEffectiveTelnyxConnectionIdSync(): string {
  const fromEnv = (process.env.TELNYX_CONNECTION_ID || '').trim();
  if (fromEnv) return fromEnv;
  return cachedTelnyxConnection?.connectionId || '';
}

async function resolveTelnyxConnectionId(
  baseUrlOverride?: string,
  forceRefresh = false,
): Promise<TelnyxConnectionLookup> {
  const fromEnv = (process.env.TELNYX_CONNECTION_ID || '').trim();
  const apiKey = (process.env.TELNYX_API_KEY || '').trim();

  if (fromEnv && !apiKey) {
    return {
      connectionId: fromEnv,
      source: 'secret',
      appName: '',
      outboundProfileId: '',
      phoneNumberId: '',
      phoneNumberAssignedConnectionId: fromEnv,
      callControlAppCount: 0,
      errorMessage: '',
      checkedAt: Date.now(),
    };
  }

  if (!apiKey) {
    const empty: TelnyxConnectionLookup = {
      connectionId: '',
      source: 'missing',
      appName: '',
      outboundProfileId: '',
      phoneNumberId: '',
      phoneNumberAssignedConnectionId: '',
      callControlAppCount: 0,
      errorMessage: '',
      checkedAt: Date.now(),
    };
    cachedTelnyxConnection = empty;
    return empty;
  }

  if (!forceRefresh && cachedTelnyxConnection) {
    const ttl = cachedTelnyxConnection.connectionId ? 120_000 : 20_000;
    if (Date.now() - cachedTelnyxConnection.checkedAt < ttl) {
      return cachedTelnyxConnection;
    }
  }

  const rawFrom = (process.env.TELNYX_FROM_NUMBER || '').trim();
  const normalizedFrom = toE164Phone(rawFrom);

  let apps: Array<{
    id?: string;
    application_name?: string;
    active?: boolean;
    webhook_event_url?: string;
    outbound?: { outbound_voice_profile_id?: string | null };
  }> = [];
  let errorMessage = '';

  try {
    const appsResp = await fetch('https://api.telnyx.com/v2/call_control_applications?page[size]=25', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(4500),
    });
    if (appsResp.ok) {
      const appsJson = (await appsResp.json()) as {
        data?: Array<{
          id?: string;
          application_name?: string;
          active?: boolean;
          webhook_event_url?: string;
          outbound?: { outbound_voice_profile_id?: string | null };
        }>;
      };
      apps = Array.isArray(appsJson.data) ? appsJson.data : [];
    } else {
      errorMessage = `Call Server 1 returned HTTP ${appsResp.status} while checking voice applications.`;
    }
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : 'Unable to reach Call Server 1.';
  }

  let phoneNumberId = '';
  let phoneNumberAssignedConnectionId = '';
  if (normalizedFrom) {
    try {
      const phoneResp = await fetch(
        `https://api.telnyx.com/v2/phone_numbers?filter[phone_number]=${encodeURIComponent(normalizedFrom)}`,
        {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(4500),
        },
      );
      if (phoneResp.ok) {
        const phoneJson = (await phoneResp.json()) as {
          data?: Array<{ id?: string; phone_number?: string; connection_id?: string }>;
        };
        const match = Array.isArray(phoneJson.data) ? phoneJson.data[0] : undefined;
        if (match) {
          phoneNumberId = match.id || '';
          phoneNumberAssignedConnectionId = match.connection_id || '';
        }
      }
    } catch {
      // ignore non-fatal phone lookup failure
    }
  }

  const webhookHint = (baseUrlOverride || '').trim().replace(/\/+$/, '');
  const matchedEnvApp = fromEnv ? apps.find((a) => a.id && a.id === fromEnv) : undefined;
  const matchedNumberApp = phoneNumberAssignedConnectionId
    ? apps.find((a) => a.id && a.id === phoneNumberAssignedConnectionId)
    : undefined;
  const matchedWebhookApp =
    apps.find(
      (a) =>
        a.active !== false &&
        a.id &&
        typeof a.webhook_event_url === 'string' &&
        (webhookHint
          ? a.webhook_event_url.includes(webhookHint)
          : a.webhook_event_url.includes('/api/webhooks/telnyx/call')),
    ) ||
    apps.find((a) => a.active !== false && a.id) ||
    apps.find((a) => Boolean(a.id));

  const chosenApp = matchedEnvApp || matchedNumberApp || matchedWebhookApp;
  const finalConnId = fromEnv || chosenApp?.id || '';
  const result: TelnyxConnectionLookup = {
    connectionId: finalConnId,
    source: fromEnv ? 'secret' : chosenApp?.id ? 'auto' : 'missing',
    appName: chosenApp?.application_name || '',
    outboundProfileId: chosenApp?.outbound?.outbound_voice_profile_id || '',
    phoneNumberId,
    phoneNumberAssignedConnectionId: phoneNumberAssignedConnectionId || (fromEnv ? fromEnv : ''),
    callControlAppCount: apps.length,
    errorMessage,
    checkedAt: Date.now(),
  };
  cachedTelnyxConnection = result;
  return result;
}

async function assignTelnyxOutboundVoiceProfile(
  apiKey: string,
  connectionId: string,
  explicitProfileId?: string,
  baseUrlOverride?: string,
): Promise<{ ok: boolean; profileId: string; error?: string }> {
  let targetProfileId = (explicitProfileId || process.env.TELNYX_OUTBOUND_PROFILE_ID || '').trim();

  if (!targetProfileId) {
    try {
      const profilesResp = await fetch('https://api.telnyx.com/v2/outbound_voice_profiles?page[size]=25', {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(4500),
      });
      if (profilesResp.ok) {
        const profilesJson = (await profilesResp.json()) as {
          data?: Array<{ id?: string; name?: string; enabled?: boolean }>;
        };
        const list = Array.isArray(profilesJson.data) ? profilesJson.data : [];
        const picked =
          list.find((p) => p.enabled !== false && Boolean(p.id)) || list.find((p) => Boolean(p.id));
        targetProfileId = picked?.id || '';
      }
    } catch {
      // ignore lookup errors; handled below
    }
  }

  if (!targetProfileId) {
    return {
      ok: false,
      profileId: '',
      error: 'No Outbound Voice Profile found on Call Server 1. Enter a Profile ID or create one in your server console.',
    };
  }

  try {
    const appResp = await fetch(
      `https://api.telnyx.com/v2/call_control_applications/${encodeURIComponent(connectionId)}`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(4500),
      },
    );
    if (!appResp.ok) {
      const errText = await appResp.text();
      return { ok: false, profileId: '', error: `Could not read Call Server 1 voice app: ${errText}` };
    }
    const appJson = (await appResp.json()) as {
      data?: {
        application_name?: string;
        webhook_event_url?: string;
        outbound?: Record<string, unknown>;
      };
    };
    const appData = appJson.data || {};
    const patchBody: Record<string, unknown> = {
      application_name: appData.application_name || 'RelayTone Voice',
      outbound: {
        ...(appData.outbound || {}),
        outbound_voice_profile_id: targetProfileId,
      },
    };
    const webhookUrl =
      appData.webhook_event_url ||
      (baseUrlOverride && baseUrlOverride.startsWith('https://')
        ? `${baseUrlOverride.replace(/\/+$/, '')}/api/webhooks/telnyx/call`
        : '');
    if (webhookUrl) {
      patchBody.webhook_event_url = webhookUrl;
    }

    const patchResp = await fetch(
      `https://api.telnyx.com/v2/call_control_applications/${encodeURIComponent(connectionId)}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(patchBody),
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!patchResp.ok) {
      const errText = await patchResp.text();
      return {
        ok: false,
        profileId: '',
        error: `Call Server 1 rejected Outbound Profile update: ${errText}`,
      };
    }

    if (cachedTelnyxConnection && cachedTelnyxConnection.connectionId === connectionId) {
      cachedTelnyxConnection = {
        ...cachedTelnyxConnection,
        outboundProfileId: targetProfileId,
        checkedAt: Date.now(),
      };
    }
    return { ok: true, profileId: targetProfileId };
  } catch (err) {
    return {
      ok: false,
      profileId: '',
      error: err instanceof Error ? err.message : 'Unable to attach Call Server 1 Outbound Profile.',
    };
  }
}

function getProviderStatus(baseUrlOverride?: string, requestedProvider?: TelephonyCarrier | null) {
  const hasTelnyxApiKey = Boolean((process.env.TELNYX_API_KEY || '').trim());
  const hasTelnyxFromNumber = Boolean((process.env.TELNYX_FROM_NUMBER || '').trim());
  const effectiveTelnyxConnectionId = getEffectiveTelnyxConnectionIdSync();
  const hasTelnyxConnectionId = Boolean(effectiveTelnyxConnectionId);
  const hasTelnyxSms = hasTelnyxApiKey && hasTelnyxFromNumber;
  const hasTelnyx = hasTelnyxSms && hasTelnyxConnectionId;
  const hasTwilio = Boolean(
    process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER,
  );
  const sw = getSignalWireConfig();
  const hasSignalwire = sw.configured;

  const preferredTelephony = requestedProvider ?? selectedTelephonyOverride;
  const selectedTelephonyProvider: TelephonyCarrier | null =
    preferredTelephony ||
    (hasTelnyx ? 'telnyx' : hasTwilio ? 'twilio' : hasSignalwire ? 'signalwire' : null);

  let activeTelephonyProvider: TelephonyCarrier | null = null;
  if (preferredTelephony === 'telnyx') {
    activeTelephonyProvider = hasTelnyx ? 'telnyx' : null;
  } else if (preferredTelephony === 'twilio') {
    activeTelephonyProvider = hasTwilio ? 'twilio' : null;
  } else if (preferredTelephony === 'signalwire') {
    activeTelephonyProvider = hasSignalwire ? 'signalwire' : null;
  } else if (hasTelnyx) {
    activeTelephonyProvider = 'telnyx';
  } else if (hasTwilio) {
    activeTelephonyProvider = 'twilio';
  } else if (hasSignalwire) {
    activeTelephonyProvider = 'signalwire';
  }

  const hasFish = Boolean(process.env.FISH_AUDIO_API_KEY);
  const hasCartesia = Boolean(process.env.CARTESIA_API_KEY);
  const hasEleven = Boolean(process.env.ELEVENLABS_API_KEY);
  const hasSelfHosted = Boolean(process.env.SELF_HOSTED_TTS_URL);
  const preferredVoice = (process.env.VOICE_CLONE_PROVIDER || '').toLowerCase();

  let activeVoiceProvider: string = 'gemini-voice-design';
  if (preferredVoice === 'fish-audio' && hasFish) activeVoiceProvider = 'fish-audio';
  else if (preferredVoice === 'cartesia' && hasCartesia) activeVoiceProvider = 'cartesia';
  else if (preferredVoice === 'self-hosted' && hasSelfHosted) activeVoiceProvider = 'self-hosted';
  else if (hasFish) activeVoiceProvider = 'fish-audio';
  else if (hasCartesia) activeVoiceProvider = 'cartesia';
  else if (hasSelfHosted) activeVoiceProvider = 'self-hosted';

  const candidateBaseUrls = [
    baseUrlOverride,
    process.env.PUBLIC_BASE_URL,
    process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL' ? process.env.APP_URL : '',
    DEFAULT_PUBLIC_BASE_URL,
  ];
  const publicBase = (
    candidateBaseUrls.find((candidate) => Boolean(candidate && isAllowedPublicBaseUrl(candidate))) ||
    DEFAULT_PUBLIC_BASE_URL
  )
    .trim()
    .replace(/\/+$/, '');

  const telnyxConnectionSource: 'secret' | 'auto' | 'missing' = (
    process.env.TELNYX_CONNECTION_ID || ''
  ).trim()
    ? 'secret'
    : effectiveTelnyxConnectionId
      ? 'auto'
      : 'missing';

  const numberForCarrier = (carrier: TelephonyCarrier | null): string => {
    if (carrier === 'telnyx') return process.env.TELNYX_FROM_NUMBER || '';
    if (carrier === 'twilio') return process.env.TWILIO_FROM_NUMBER || '';
    // SignalWire accounts never receive a shared default number; users must buy their own.
    if (carrier === 'signalwire') return '';
    return '';
  };

  return {
    telephonyConfigured: hasTelnyx || hasTwilio || hasSignalwire,
    telnyxConfigured: hasTelnyx,
    telnyxSmsConfigured: hasTelnyxSms,
    telnyxApiKeyConfigured: hasTelnyxApiKey,
    telnyxFromNumberConfigured: hasTelnyxFromNumber,
    telnyxConnectionIdConfigured: hasTelnyxConnectionId,
    telnyxConnectionSource,
    telnyxAppName: cachedTelnyxConnection?.appName || '',
    telnyxOutboundProfileAssigned: Boolean(cachedTelnyxConnection?.outboundProfileId),
    telnyxCallControlAppCount: cachedTelnyxConnection?.callControlAppCount ?? 0,
    telnyxNumberLinked: Boolean(
      effectiveTelnyxConnectionId &&
        cachedTelnyxConnection?.phoneNumberAssignedConnectionId &&
        cachedTelnyxConnection.phoneNumberAssignedConnectionId === effectiveTelnyxConnectionId,
    ),
    telnyxConnectionError: cachedTelnyxConnection?.errorMessage || '',
    twilioConfigured: hasTwilio,
    signalwireConfigured: hasSignalwire,
    signalwireFromNumber: '',
    signalwireMissingFields: sw.missing,
    telnyxFromNumber: process.env.TELNYX_FROM_NUMBER || '',
    twilioFromNumber: process.env.TWILIO_FROM_NUMBER || '',
    selectedTelephonyProvider,
    activeTelephonyProvider,
    fromNumber: numberForCarrier(activeTelephonyProvider) || numberForCarrier(selectedTelephonyProvider),
    voiceCloneConfigured: hasFish || hasCartesia || hasSelfHosted,
    activeVoiceProvider,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    deepgramConfigured: Boolean(getDeepgramApiKey()),
    assemblyaiConfigured: Boolean(getAssemblyAiApiKey()),
    speechToSpeechAvailable: hasEleven,
    rvcConfigured: getRvcConfig().configured,
    seedVcConfigured: getRvcConfig().configured,
    rvcWsUrlConfigured: getRvcConfig().configured,
    websocketEnabled: true,
    webhookUrlTelnyx: publicBase ? `${publicBase}/api/webhooks/telnyx/sms` : '/api/webhooks/telnyx/sms',
    webhookUrlTwilio: publicBase ? `${publicBase}/api/webhooks/twilio/sms` : '/api/webhooks/twilio/sms',
    webhookUrlSignalwire: publicBase ? `${publicBase}/api/webhooks/signalwire/sms` : '/api/webhooks/signalwire/sms',
    callWebhookUrlTelnyx: publicBase ? `${publicBase}/api/webhooks/telnyx/call` : '/api/webhooks/telnyx/call',
    callWebhookUrlTwilio: publicBase ? `${publicBase}/api/webhooks/twilio/call` : '/api/webhooks/twilio/call',
    callWebhookUrlSignalwire: publicBase ? `${publicBase}/api/webhooks/signalwire/call` : '/api/webhooks/signalwire/call',
  };
}

let cachedReachability: { url: string; reachable: boolean; message: string; expiresAt: number } | null = null;

async function probePublicWebhookUrl(baseUrl: string): Promise<{ reachable: boolean; message: string }> {
  const cleanUrl = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanUrl || cleanUrl.startsWith('http://localhost') || cleanUrl.startsWith('http://127.')) {
    return {
      reachable: false,
      message:
        'Localhost URLs cannot receive external call server webhooks. Set PUBLIC_BASE_URL to an allowed https://relaytones.com domain or use Audio Test mode.',
    };
  }
  if (!isAllowedPublicBaseUrl(cleanUrl)) {
    return {
      reachable: false,
      message:
        `Webhook URL "${cleanUrl}" is not on the allowed domain list. Use https://app.relaytones.com (or another allowed relaytones.com subdomain).`,
    };
  }
  if (cachedReachability && cachedReachability.url === cleanUrl && cachedReachability.expiresAt > Date.now()) {
    return { reachable: cachedReachability.reachable, message: cachedReachability.message };
  }
  try {
    const resp = await fetch(`${cleanUrl}/api/health`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(2500),
    });
    const loc = resp.headers.get('location') || '';
    let result: { reachable: boolean; message: string };
    if (resp.status === 200) {
      result = { reachable: true, message: '' };
    } else if (loc.includes('__cookie_check') || cleanUrl.includes('ais-dev-')) {
      result = {
        reachable: false,
        message:
          'This private session URL requires sign-in, so external call servers cannot reach your voice stream yet. Switch Call Routing to Audio Test here, or Publish the app (or set PUBLIC_BASE_URL) for live phone calls.',
      };
    } else {
      result = {
        reachable: false,
        message: `Call servers could not reach ${cleanUrl} (HTTP ${resp.status}). Check your DNS or PUBLIC_BASE_URL.`,
      };
    }
    cachedReachability = { url: cleanUrl, ...result, expiresAt: Date.now() + 60_000 };
    return result;
  } catch (err) {
    const result = {
      reachable: false,
      message: `Could not reach public server URL (${cleanUrl}): ${err instanceof Error ? err.message : 'network error'}.`,
    };
    cachedReachability = { url: cleanUrl, ...result, expiresAt: Date.now() + 20_000 };
    return result;
  }
}

function normalizePhone(raw: string): string {
  return raw.replace(/[^\d+]/g, '');
}

function toE164Phone(raw: string, referenceFromNumber?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  if (hasPlus) {
    return `+${digits}`;
  }
  if (digits.startsWith('00') && digits.length > 6) {
    return `+${digits.slice(2)}`;
  }
  const refDigits = (referenceFromNumber || '').replace(/\D/g, '');
  const isNanpRef = !refDigits || (refDigits.length === 11 && refDigits.startsWith('1'));
  if (digits.length === 10 && isNanpRef) {
    return `+1${digits}`;
  }
  if (digits.startsWith('0') && refDigits) {
    const nationalLen = digits.length - 1;
    const ccLen = refDigits.length - nationalLen;
    if (ccLen >= 1 && ccLen <= 3 && nationalLen >= 7) {
      return `+${refDigits.slice(0, ccLen)}${digits.slice(1)}`;
    }
  }
  return `+${digits}`;
}

function isValidPhone(phone: string): boolean {
  return /^\+[1-9]\d{6,14}$/.test(phone);
}

let warnedInvalidPublicBaseUrl = false;

function getBaseUrl(req: { headers: http.IncomingHttpHeaders; protocol?: string }): string {
  // 1. Prefer an explicitly configured PUBLIC_BASE_URL only if it passes allowlist & SSRF checks.
  // Never honor *.onrender.com (e.g. legacy relaytone.onrender.com) or arbitrary untrusted hosts.
  const configuredPublic = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configuredPublic) {
    if (isAllowedPublicBaseUrl(configuredPublic)) {
      return configuredPublic;
    }
    if (!warnedInvalidPublicBaseUrl) {
      warnedInvalidPublicBaseUrl = true;
      console.warn(
        `[Security] Ignoring disallowed PUBLIC_BASE_URL (${configuredPublic}); falling back to allowlisted relaytones.com host.`,
      );
    }
  }

  // 2. If the current request arrived on a strictly allowlisted relaytones.com hostname, use it.
  const reqHost = getEffectiveRequestHostname(req);
  if (reqHost && isStrictlyAllowlistedProdHostname(reqHost)) {
    return `https://${reqHost}`;
  }

  // 3. Fall back to APP_URL only if it points to an allowlisted HTTPS domain (never *.onrender.com).
  const appUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (appUrl && appUrl !== 'MY_APP_URL' && isAllowedPublicBaseUrl(appUrl)) {
    return appUrl;
  }

  // 4. In non-production preview, allow verified dev preview hosts when not hitting blocked hosts.
  if (
    process.env.NODE_ENV !== 'production' &&
    reqHost &&
    !isBlockedLegacyHost(reqHost) &&
    isAllowedHostname(reqHost)
  ) {
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || reqHost)
      .split(',')[0]
      .trim();
    const isLocal = reqHost === 'localhost' || reqHost === '127.0.0.1' || reqHost === '::1';
    const scheme = isLocal ? 'http' : 'https';
    if (/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost)) {
      return `${scheme}://${rawHost}`.replace(/\/+$/, '');
    }
  }

  return DEFAULT_PUBLIC_BASE_URL;
}

async function synthesizeVoiceClip(params: {
  text: string;
  voiceProvider: string;
  voiceId?: string;
  stylePrompt?: string;
  baseVoiceName?: string;
}): Promise<{ buffer: Buffer; mimeType: string; mulawBuffer?: Buffer; provider: string; estimatedCostCents: number }> {
  const { text, voiceProvider, voiceId, stylePrompt, baseVoiceName } = params;
  const charCount = text.length;

  if (voiceProvider === 'deepgram-aura' && getDeepgramApiKey()) {
    return synthesizeDeepgramAuraClip({ text, voiceId, baseVoiceName });
  }

  if (voiceProvider === 'fish-audio' && process.env.FISH_AUDIO_API_KEY && voiceId) {
    const providerText = formatTtsTextForProvider(text, 'fish-audio');
    const resp = await fetch('https://api.fish.audio/v1/tts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.FISH_AUDIO_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: providerText,
        reference_id: voiceId,
        format: 'wav',
        sample_rate: 24000,
        latency: 'balanced',
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Fish Audio TTS failed (${resp.status}): ${errText}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return {
      buffer: buf,
      mimeType: 'audio/wav',
      mulawBuffer: wavOrPcmToMulaw8k(buf, 24000),
      provider: 'fish-audio',
      estimatedCostCents: Number(((charCount / 1000) * 1.5).toFixed(3)),
    };
  }

  if (voiceProvider === 'cartesia' && process.env.CARTESIA_API_KEY && voiceId) {
    const cartesiaKey = stripWrappingQuotes(process.env.CARTESIA_API_KEY);
    const sonic3Text = formatTtsTextForProvider(text, 'cartesia', 'sonic-3');
    let resp = await fetch('https://api.cartesia.ai/tts/bytes', {
      method: 'POST',
      headers: {
        'X-API-Key': cartesiaKey,
        'Cartesia-Version': '2025-04-16',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model_id: 'sonic-3',
        transcript: sonic3Text,
        voice: { mode: 'id', id: voiceId },
        output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 24000 },
      }),
    });
    if (!resp.ok && (resp.status === 400 || resp.status === 404 || resp.status === 422)) {
      const sonic2Text = formatTtsTextForProvider(text, 'cartesia', 'sonic-2');
      resp = await fetch('https://api.cartesia.ai/tts/bytes', {
        method: 'POST',
        headers: {
          'X-API-Key': cartesiaKey,
          'Cartesia-Version': '2024-11-13',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model_id: 'sonic-2',
          transcript: sonic2Text,
          voice: { mode: 'id', id: voiceId },
          output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 24000 },
        }),
      });
    }
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Cartesia TTS failed (${resp.status}): ${errText}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return {
      buffer: buf,
      mimeType: 'audio/wav',
      mulawBuffer: wavOrPcmToMulaw8k(buf, 24000),
      provider: 'cartesia',
      estimatedCostCents: Number(((charCount / 1000) * 4.0).toFixed(3)),
    };
  }

  if (voiceProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY && voiceId) {
    const providerText = formatTtsTextForProvider(text, 'elevenlabs');
    const resp = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=ulaw_8000`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': process.env.ELEVENLABS_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: providerText,
          model_id: 'eleven_flash_v2_5',
        }),
      },
    );
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`ElevenLabs TTS failed (${resp.status}): ${errText}`);
    }
    const mulawBuf = Buffer.from(await resp.arrayBuffer());
    const wavBuf = pcm16BufferToWav(mulawToPcm16Buffer(mulawBuf), 8000);
    return {
      buffer: wavBuf,
      mimeType: 'audio/wav',
      mulawBuffer: mulawBuf,
      provider: 'elevenlabs',
      estimatedCostCents: Number(((charCount / 1000) * 15.0).toFixed(3)),
    };
  }

  if (voiceProvider === 'self-hosted' && process.env.SELF_HOSTED_TTS_URL) {
    const providerText = formatTtsTextForProvider(text, 'self-hosted');
    const urlCheck = validateOutboundWorkerUrl(process.env.SELF_HOSTED_TTS_URL, ['https:', 'http:']);
    if (!urlCheck.ok) {
      throw new Error(urlCheck.error || 'Self-hosted TTS URL is not allowed.');
    }
    const targetUrl = new URL('/tts', urlCheck.url).toString();
    const resp = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: providerText, voice_id: voiceId || 'owner' }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Self-hosted TTS failed (${resp.status}): ${errText}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return {
      buffer: buf,
      mimeType: 'audio/wav',
      provider: 'self-hosted',
      estimatedCostCents: 0,
    };
  }

  const dgKey = getDeepgramApiKey();
  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);

  if (!hasGeminiKey && !dgKey) {
    throw new Error('Speech synthesis credentials are missing in server configuration.');
  }

  if (dgKey && (Date.now() < geminiTtsCooldownUntil || !hasGeminiKey)) {
    return synthesizeDeepgramAuraClip({ text, baseVoiceName });
  }

  const chosenVoice =
    baseVoiceName && ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(baseVoiceName)
      ? baseVoiceName
      : 'Charon';

  const hasLaughter = /\[laughter\]/i.test(text);
  const ttsModels = hasLaughter
    ? (['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'] as const)
    : (['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'] as const);
  let ttsResp: Awaited<ReturnType<typeof ttsAi.models.generateContent>> | null = null;
  let lastTtsErr: unknown = null;

  for (const modelName of ttsModels) {
    try {
      const modelText = formatTtsTextForProvider(
        text,
        'gemini-voice-design',
        modelName === 'gemini-3.8-flash-tts' ? 'gemini-flash' : 'gemini-lite',
      );
      // Fast failover when Deepgram Aura-2 is available instead of stalling on multi-second retries
      const maxRetries = dgKey ? 0 : 2;
      ttsResp = await withGeminiRetry(
        () =>
          ttsAi.models.generateContent({
            model: modelName,
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    text: modelText,
                    speechMetadata: {
                      style: stylePrompt || 'Warm, clear, conversational business owner tone',
                    },
                  } as { text: string },
                ],
              },
            ],
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: chosenVoice },
                },
              },
            },
          }),
        maxRetries,
      );
      if (ttsResp.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data) {
        break;
      }
    } catch (err) {
      lastTtsErr = err;
      if (isTransientGeminiError(err)) {
        geminiTtsCooldownUntil = Date.now() + 90_000;
        if (dgKey) {
          console.warn('Gemini TTS transient spike; routing speech through Deepgram Aura-2.');
          return synthesizeDeepgramAuraClip({ text, baseVoiceName });
        }
      } else {
        throw err;
      }
    }
  }

  const base64Audio = ttsResp?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!base64Audio) {
    if (dgKey) {
      geminiTtsCooldownUntil = Date.now() + 90_000;
      return synthesizeDeepgramAuraClip({ text, baseVoiceName });
    }
    if (lastTtsErr) throw lastTtsErr;
    throw new Error('Voice synthesis did not return an audio payload.');
  }
  const rawBuf = Buffer.from(base64Audio, 'base64');
  const wavBuffer = ensurePlayableWavBuffer(rawBuf);
  return {
    buffer: wavBuffer,
    mimeType: 'audio/wav',
    mulawBuffer: wavOrPcmToMulaw8k(wavBuffer, 24000),
    provider: 'gemini-voice-design',
    estimatedCostCents: Number(((charCount / 1000) * 0.5).toFixed(3)),
  };
}

let geminiTtsCooldownUntil = 0;
let geminiSttCooldownUntil = 0;

const ALLOWED_DEEPGRAM_AURA_VOICES = new Set<string>([
  'aura-2-thalia-en',
  'aura-2-apollo-en',
  'aura-2-athena-en',
  'aura-2-orion-en',
  'aura-2-andromeda-en',
  'aura-2-zeus-en',
  'aura-2-arcas-en',
  'aura-2-luna-en',
  'aura-asteria-en',
  'aura-orion-en',
  'aura-luna-en',
  'aura-zeus-en',
]);

const DEEPGRAM_AURA_FALLBACK_MAP: Record<string, string> = {
  'aura-2-thalia-en': 'aura-asteria-en',
  'aura-2-apollo-en': 'aura-orion-en',
  'aura-2-athena-en': 'aura-asteria-en',
  'aura-2-orion-en': 'aura-orion-en',
  'aura-2-andromeda-en': 'aura-luna-en',
  'aura-2-zeus-en': 'aura-zeus-en',
  'aura-2-arcas-en': 'aura-orion-en',
  'aura-2-luna-en': 'aura-luna-en',
};

function mapBaseVoiceToDeepgramAura(baseVoiceName?: string): { primary: string; fallback: string } {
  switch (baseVoiceName) {
    case 'Fenrir':
      return { primary: 'aura-2-apollo-en', fallback: 'aura-zeus-en' };
    case 'Puck':
      return { primary: 'aura-2-zeus-en', fallback: 'aura-helios-en' };
    case 'Kore':
      return { primary: 'aura-2-thalia-en', fallback: 'aura-asteria-en' };
    case 'Zephyr':
      return { primary: 'aura-2-andromeda-en', fallback: 'aura-luna-en' };
    case 'Charon':
    default:
      return { primary: 'aura-2-orion-en', fallback: 'aura-orion-en' };
  }
}

const resolvedAuraModelCache = new Map<string, string>();

function resolveDeepgramAuraModel(
  explicitVoiceId?: string,
  baseVoiceName?: string,
): { primary: string; fallback: string } {
  const cleaned = typeof explicitVoiceId === 'string' ? explicitVoiceId.trim().toLowerCase() : '';
  if (cleaned && ALLOWED_DEEPGRAM_AURA_VOICES.has(cleaned)) {
    return {
      primary: resolvedAuraModelCache.get(cleaned) || cleaned,
      fallback: DEEPGRAM_AURA_FALLBACK_MAP[cleaned] || 'aura-asteria-en',
    };
  }
  const mapped = mapBaseVoiceToDeepgramAura(baseVoiceName);
  return {
    primary: resolvedAuraModelCache.get(mapped.primary) || mapped.primary,
    fallback: mapped.fallback,
  };
}

async function synthesizeDeepgramAuraMp3(params: {
  text: string;
  voiceId?: string;
  baseVoiceName?: string;
}): Promise<{ buffer: Buffer; mimeType: string; model: string }> {
  const dgKey = getDeepgramApiKey();
  if (!dgKey) {
    throw new Error('DEEPGRAM_API_KEY is not configured.');
  }
  const dgText = formatTtsTextForProvider(params.text, 'deepgram') || params.text.trim();
  const { primary, fallback } = resolveDeepgramAuraModel(params.voiceId, params.baseVoiceName);
  const models = Array.from(new Set([primary, fallback, 'aura-asteria-en']));
  let lastErr = 'Deepgram Aura TTS failed.';

  for (const model of models) {
    const resp = await fetch(
      `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}&encoding=mp3`,
      {
        method: 'POST',
        headers: {
          Authorization: `Token ${dgKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: dgText }),
        signal: AbortSignal.timeout(12_000),
      },
    );
    if (resp.ok) {
      const rawBuf = Buffer.from(await resp.arrayBuffer());
      return {
        buffer: rawBuf,
        mimeType: 'audio/mpeg',
        model,
      };
    }
    const errText = await resp.text().catch(() => '');
    lastErr = `Deepgram Aura TTS failed (${resp.status}): ${errText}`;
    if (resp.status !== 400 && resp.status !== 404 && resp.status !== 422) {
      throw new Error(lastErr);
    }
  }
  throw new Error(lastErr);
}

async function synthesizeDeepgramAuraClip(params: {
  text: string;
  voiceId?: string;
  baseVoiceName?: string;
}): Promise<{ buffer: Buffer; mimeType: string; mulawBuffer?: Buffer; provider: string; estimatedCostCents: number }> {
  const dgKey = getDeepgramApiKey();
  if (!dgKey) {
    throw new Error('DEEPGRAM_API_KEY is not configured.');
  }
  const dgText = formatTtsTextForProvider(params.text, 'deepgram') || params.text.trim();
  const { primary, fallback } = resolveDeepgramAuraModel(params.voiceId, params.baseVoiceName);
  const models = Array.from(new Set([primary, fallback, 'aura-asteria-en']));
  let lastErr = 'Deepgram Aura TTS failed.';

  for (const model of models) {
    const resp = await fetch(
      `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}&encoding=linear16&container=wav&sample_rate=24000`,
      {
        method: 'POST',
        headers: {
          Authorization: `Token ${dgKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: dgText }),
        signal: AbortSignal.timeout(12_000),
      },
    );
    if (resp.ok) {
      const rawBuf = Buffer.from(await resp.arrayBuffer());
      const wavBuffer = ensurePlayableWavBuffer(rawBuf);
      return {
        buffer: wavBuffer,
        mimeType: 'audio/wav',
        mulawBuffer: wavOrPcmToMulaw8k(wavBuffer, 24000),
        provider: 'deepgram-aura',
        estimatedCostCents: Number(((params.text.length / 1000) * 3.0).toFixed(3)),
      };
    }
    const errText = await resp.text().catch(() => '');
    lastErr = `Deepgram Aura TTS failed (${resp.status}): ${errText}`;
    if (resp.status !== 400 && resp.status !== 404 && resp.status !== 422) {
      throw new Error(lastErr);
    }
  }
  throw new Error(lastErr);
}

interface SanitizedAgentApiTool {
  id: string;
  name: string;
  description: string;
  url: string;
  method: 'GET' | 'POST';
  authHeaderName?: string;
  authHeaderValue?: string;
  enabled: boolean;
}

interface SanitizedAgentRuntimeConfig {
  id: string;
  name: string;
  role: string;
  greeting: string;
  afterHoursGreeting?: string;
  instructions: string;
  language: string;
  sttProvider: 'deepgram' | 'assemblyai';
  voiceEngine: 'deepgram-aura' | 'cloned-voice';
  auraVoiceModel: string;
  voiceProvider?: string;
  voiceId?: string;
  baseVoiceName?: string;
  interruptionsEnabled: boolean;
  silenceTimeoutSec: number;
  speakingSpeed?: 'calm' | 'normal' | 'brisk';
  voiceTone?: 'warm' | 'professional' | 'concise' | 'energetic';
  transferPhone?: string;
  autoTransferEnabled?: boolean;
  apiTools?: SanitizedAgentApiTool[];
  scheduleMode?: 'always' | 'business_hours' | 'after_hours';
  timezone?: string;
  businessHoursStart?: string;
  businessHoursEnd?: string;
  businessDays?: number[];
  knowledge: Array<{ label: string; detail: string }>;
  announceAi: boolean;
}

function sanitizeAgentRuntimeConfig(raw: unknown): SanitizedAgentRuntimeConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const cleanStr = (v: unknown, maxLen: number) =>
    typeof v === 'string'
      ? v.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen)
      : '';
  const name = cleanStr(obj.name, 80) || 'Relaytone Agent';
  const role = cleanStr(obj.role, 120) || 'Voice assistant';
  const greeting =
    cleanStr(obj.greeting, 400) || `Hello, thanks for calling. How can I help you today?`;
  const afterHoursGreeting = cleanStr(obj.afterHoursGreeting, 400) || undefined;
  const instructions =
    cleanStr(obj.instructions, 1600) ||
    'Be warm, concise, and helpful. Answer caller questions in 1 to 2 short spoken sentences.';
  const language = cleanStr(obj.language, 40) || 'English';
  const sttProvider: 'deepgram' | 'assemblyai' =
    obj.sttProvider === 'assemblyai' ? 'assemblyai' : 'deepgram';
  const voiceEngine: 'deepgram-aura' | 'cloned-voice' =
    obj.voiceEngine === 'cloned-voice' ? 'cloned-voice' : 'deepgram-aura';
  const auraVoiceModel = resolveDeepgramAuraModel(
    typeof obj.auraVoiceModel === 'string' ? obj.auraVoiceModel : 'aura-2-thalia-en',
  ).primary;
  const rawKnowledge = Array.isArray(obj.knowledge) ? obj.knowledge.slice(0, 14) : [];
  const knowledge = rawKnowledge
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const rec = item as Record<string, unknown>;
      const label = cleanStr(rec.label, 80);
      const detail = cleanStr(rec.detail, 260);
      return label || detail ? { label: label || 'Note', detail } : null;
    })
    .filter((k): k is { label: string; detail: string } => Boolean(k));
  const rawTools = Array.isArray(obj.apiTools) ? obj.apiTools.slice(0, 8) : [];
  const apiTools: SanitizedAgentApiTool[] = rawTools
    .map((item, idx): SanitizedAgentApiTool | null => {
      if (!item || typeof item !== 'object') return null;
      const rec = item as Record<string, unknown>;
      const url = cleanStr(rec.url, 400);
      const toolName = cleanStr(rec.name, 60).replace(/[^a-zA-Z0-9_\- ]/g, '');
      if (!url || !toolName || !rec.enabled) return null;
      const methodRaw = cleanStr(rec.method, 8).toUpperCase();
      return {
        id: cleanStr(rec.id, 80) || `tool-${idx + 1}`,
        name: toolName,
        description: cleanStr(rec.description, 220),
        url,
        method: methodRaw === 'GET' ? 'GET' : 'POST',
        authHeaderName: cleanStr(rec.authHeaderName, 64) || undefined,
        authHeaderValue: cleanStr(rec.authHeaderValue, 240) || undefined,
        enabled: true,
      };
    })
    .filter((t): t is SanitizedAgentApiTool => t !== null);
  const silenceRaw = Number(obj.silenceTimeoutSec);
  const silenceTimeoutSec =
    Number.isFinite(silenceRaw) && silenceRaw >= 0.4 && silenceRaw <= 3.0 ? silenceRaw : 1.0;
  const speedRaw = cleanStr(obj.speakingSpeed, 16);
  const speakingSpeed: 'calm' | 'normal' | 'brisk' =
    speedRaw === 'calm' || speedRaw === 'brisk' ? speedRaw : 'normal';
  const toneRaw = cleanStr(obj.voiceTone, 24);
  const voiceTone: 'warm' | 'professional' | 'concise' | 'energetic' =
    toneRaw === 'professional' || toneRaw === 'concise' || toneRaw === 'energetic'
      ? toneRaw
      : 'warm';
  const schedRaw = cleanStr(obj.scheduleMode, 24);
  const scheduleMode: 'always' | 'business_hours' | 'after_hours' =
    schedRaw === 'business_hours' || schedRaw === 'after_hours' ? schedRaw : 'always';
  const timezone = cleanStr(obj.timezone, 64) || 'America/New_York';
  const startRaw = cleanStr(obj.businessHoursStart, 8);
  const businessHoursStart = /^([01]\d|2[0-3]):[0-5]\d$/.test(startRaw) ? startRaw : '09:00';
  const endRaw = cleanStr(obj.businessHoursEnd, 8);
  const businessHoursEnd = /^([01]\d|2[0-3]):[0-5]\d$/.test(endRaw) ? endRaw : '18:00';
  const businessDays = Array.isArray(obj.businessDays)
    ? Array.from(
        new Set(
          obj.businessDays
            .map((d) => Number(d))
            .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
        ),
      )
    : [1, 2, 3, 4, 5];
  const transferPhone = cleanStr(obj.transferPhone, 32) || undefined;

  return {
    id: cleanStr(obj.id, 80) || 'agent-runtime',
    name,
    role,
    greeting,
    afterHoursGreeting,
    instructions,
    language,
    sttProvider,
    voiceEngine,
    auraVoiceModel,
    voiceProvider: cleanStr(obj.voiceProvider, 40) || undefined,
    voiceId: cleanStr(obj.voiceId, 120) || undefined,
    baseVoiceName: cleanStr(obj.baseVoiceName, 40) || 'Charon',
    interruptionsEnabled: obj.interruptionsEnabled !== false,
    silenceTimeoutSec,
    speakingSpeed,
    voiceTone,
    transferPhone,
    autoTransferEnabled: Boolean(obj.autoTransferEnabled),
    apiTools,
    scheduleMode,
    timezone,
    businessHoursStart,
    businessHoursEnd,
    businessDays,
    knowledge,
    announceAi: Boolean(obj.announceAi),
  };
}

function redactSensitivePii(raw: string): { text: string; redacted: boolean } {
  if (!raw) return { text: '', redacted: false };
  let out = raw;
  let changed = false;
  const replaceWithFlag = (re: RegExp, replacement: string | ((...args: string[]) => string)) => {
    const next =
      typeof replacement === 'function'
        ? out.replace(re, replacement as (...args: string[]) => string)
        : out.replace(re, replacement);
    if (next !== out) {
      changed = true;
      out = next;
    }
  };
  // Payment card numbers (13–19 digits with optional spaces/dashes)
  replaceWithFlag(/\b(?:\d[ -]*?){13,19}\b/g, '[CARD-REDACTED]');
  // US SSN (XXX-XX-XXXX)
  replaceWithFlag(/\b\d{3}-\d{2}-\d{4}\b/g, '[SSN-REDACTED]');
  // BVN / NIN / 11-digit national ID following keyword
  replaceWithFlag(/\b(bvn|nin|ssn|tax id|account number)\s*(?:is|:|#)?\s*\d[\d -]{7,16}\b/gi, (_m, k) => `${k} [ID-REDACTED]`);
  // PIN / CVV / OTP / passcode followed by 3-8 digits
  replaceWithFlag(/\b(pin|cvv|cvc|otp|passcode|security code)\s*(?:is|:|#)?\s*\d{3,8}\b/gi, (_m, k) => `${k} [SECRET-REDACTED]`);
  return { text: out, redacted: changed };
}

const BLOCKED_TOOL_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'connection',
  'cookie',
  'transfer-encoding',
  'upgrade',
  'x-forwarded-for',
  'x-forwarded-host',
]);

async function executeAgentApiTool(
  tool: SanitizedAgentApiTool,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; dataText: string }> {
  let targetUrl = await validatePublicHttpUrl(tool.url);
  const headers: Record<string, string> = {
    Accept: 'application/json, text/plain;q=0.9',
    'User-Agent': 'RelaytoneAgentTool/1.0',
  };
  if (tool.authHeaderName && tool.authHeaderValue) {
    const headerKey = tool.authHeaderName.trim();
    if (
      /^[A-Za-z0-9-]+$/.test(headerKey) &&
      !BLOCKED_TOOL_HEADER_NAMES.has(headerKey.toLowerCase())
    ) {
      headers[headerKey] = tool.authHeaderValue.trim().slice(0, 240);
    }
  }
  let fetchInit: RequestInit = {
    method: tool.method,
    redirect: 'manual',
    headers,
    signal: AbortSignal.timeout(4500),
  };
  if (tool.method === 'GET') {
    for (const [k, v] of Object.entries(payload)) {
      if (v !== undefined && v !== null && String(v).trim()) {
        targetUrl.searchParams.set(k, String(v).slice(0, 200));
      }
    }
  } else {
    headers['Content-Type'] = 'application/json';
    fetchInit.body = JSON.stringify(payload);
  }

  let resp: globalThis.Response | null = null;
  for (let hop = 0; hop < 2; hop += 1) {
    resp = await fetch(targetUrl.toString(), fetchInit);
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) break;
      targetUrl = await validatePublicHttpUrl(new URL(loc, targetUrl).toString());
      continue;
    }
    break;
  }
  if (!resp) {
    return { ok: false, status: 502, dataText: 'No response from tool endpoint.' };
  }
  const reader = resp.body?.getReader();
  const maxBytes = 40 * 1024;
  let received = 0;
  const chunks: Uint8Array[] = [];
  if (reader) {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const take = Math.min(value.byteLength, maxBytes - received);
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        received += take;
      }
    }
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
  const text = Buffer.concat(chunks.map((c) => Buffer.from(c)))
    .toString('utf8')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200);
  return { ok: resp.ok, status: resp.status, dataText: text || `HTTP ${resp.status}` };
}

async function resolveMidCallApiToolContext(
  agent: SanitizedAgentRuntimeConfig,
  callerText: string,
): Promise<string> {
  const tools = (agent.apiTools || []).filter((t) => t.enabled && t.url);
  if (tools.length === 0) return '';
  const lower = callerText.toLowerCase();
  const hasLookupIntent =
    /\b(check|status|track|lookup|verify|freeze|block|dispute|ticket|balance|order|transfer|transaction|reference|ref|account|booking|confirm|id|number)\b/i.test(
      lower,
    ) || /\b[A-Z0-9]{5,}\b/.test(callerText);
  if (!hasLookupIntent) return '';

  // Match best tool by keyword overlap with tool name/description, or first tool if only 1 is configured
  let picked = tools[0];
  if (tools.length > 1) {
    let bestScore = -1;
    for (const tool of tools) {
      const words = `${tool.name} ${tool.description}`
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3);
      let score = 0;
      for (const w of words) {
        if (lower.includes(w)) score += 1;
      }
      if (score > bestScore) {
        bestScore = score;
        picked = tool;
      }
    }
    if (bestScore <= 0) return '';
  }

  try {
    const refMatch = callerText.match(/\b([A-Za-z]{0,4}\d{4,16}|[A-Z0-9-]{6,20})\b/);
    const res = await executeAgentApiTool(picked, {
      query: callerText.slice(0, 300),
      reference: refMatch ? refMatch[1] : '',
      agentName: agent.name,
    });
    if (!res.dataText) return '';
    return `LIVE API RESULT from tool "${picked.name}" (HTTP ${res.status}): ${res.dataText}`;
  } catch {
    return '';
  }
}

function evaluateAgentSchedule(
  agent: {
    scheduleMode?: string;
    timezone?: string;
    businessHoursStart?: string;
    businessHoursEnd?: string;
    businessDays?: number[];
    greeting?: string;
    afterHoursGreeting?: string;
  },
  now = new Date(),
): { withinBusinessHours: boolean; shouldAutoAnswer: boolean; effectiveGreeting: string } {
  const mode = agent.scheduleMode || 'always';
  const tz = agent.timezone || 'America/New_York';
  const parseMinutes = (hhmm: string | undefined, fallback: number): number => {
    if (!hhmm || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) return fallback;
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  };
  const startMin = parseMinutes(agent.businessHoursStart, 9 * 60);
  const endMin = parseMinutes(agent.businessHoursEnd, 18 * 60);
  const days = Array.isArray(agent.businessDays) && agent.businessDays.length > 0
    ? agent.businessDays
    : [1, 2, 3, 4, 5];

  let dayIdx = now.getUTCDay();
  let curMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const wdStr = parts.find((p) => p.type === 'weekday')?.value || '';
    if (wdStr in wdMap) dayIdx = wdMap[wdStr];
    const h = Number(parts.find((p) => p.type === 'hour')?.value || '0') % 24;
    const m = Number(parts.find((p) => p.type === 'minute')?.value || '0');
    curMin = h * 60 + m;
  } catch {
    // Fallback to UTC time if timezone is unrecognized
  }

  const inDay = days.includes(dayIdx);
  const inWindow =
    startMin <= endMin
      ? curMin >= startMin && curMin < endMin
      : curMin >= startMin || curMin < endMin;
  const withinBusinessHours = inDay && inWindow;

  const baseGreeting = agent.greeting || 'Hello, thanks for calling! How can I help you today?';
  const afterGreeting = (agent.afterHoursGreeting || '').trim() || baseGreeting;

  if (mode === 'business_hours') {
    return {
      withinBusinessHours,
      shouldAutoAnswer: withinBusinessHours,
      effectiveGreeting: baseGreeting,
    };
  }
  if (mode === 'after_hours') {
    return {
      withinBusinessHours,
      shouldAutoAnswer: !withinBusinessHours,
      effectiveGreeting: afterGreeting,
    };
  }
  return {
    withinBusinessHours,
    shouldAutoAnswer: true,
    effectiveGreeting: withinBusinessHours ? baseGreeting : afterGreeting,
  };
}

function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().toLowerCase();
  if (!cleaned) return true;
  if (cleaned.startsWith('::ffff:')) {
    return isPrivateOrReservedIp(cleaned.slice(7));
  }
  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    const octets = cleaned.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }
  if (ipVersion === 6) {
    if (cleaned === '::' || cleaned === '::1') return true;
    if (cleaned.startsWith('fc') || cleaned.startsWith('fd')) return true; // ULA fc00::/7
    if (/^fe[89ab]/.test(cleaned)) return true; // Link-local fe80::/10
    if (cleaned.startsWith('ff')) return true; // Multicast
    return false;
  }
  return true;
}

async function validatePublicHttpUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Enter a valid public website URL starting with https:// or http://.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only public http:// and https:// URLs are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed.');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localhost') ||
    hostname === 'metadata.google.internal'
  ) {
    throw new Error('Private or internal hostnames cannot be imported.');
  }
  if (net.isIP(hostname) && isPrivateOrReservedIp(hostname)) {
    throw new Error('Private or reserved IP addresses cannot be imported.');
  }
  const records = await dns.lookup(hostname, { all: true }).catch(() => []);
  if (!records.length) {
    throw new Error('Could not resolve that website hostname.');
  }
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error('Target host resolves to a private network address and cannot be imported.');
    }
  }
  return parsed;
}

async function fetchPublicWebsiteTextForKnowledge(rawUrl: string): Promise<{ finalUrl: string; text: string }> {
  let currentUrl = await validatePublicHttpUrl(rawUrl);
  let resp: globalThis.Response | null = null;
  for (let hop = 0; hop < 3; hop += 1) {
    resp = await fetch(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'RelaytoneKnowledgeBot/1.0 (+https://relaytone.com)',
        Accept: 'text/html,text/plain,application/json;q=0.8,*/*;q=0.5',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) break;
      const nextUrl = new URL(loc, currentUrl).toString();
      currentUrl = await validatePublicHttpUrl(nextUrl);
      continue;
    }
    break;
  }
  if (!resp || !resp.ok) {
    throw new Error(`Website returned HTTP ${resp ? resp.status : 'error'}. Check that the page is publicly accessible.`);
  }
  const reader = resp.body?.getReader();
  const maxBytes = 250 * 1024;
  let received = 0;
  const chunks: Uint8Array[] = [];
  if (reader) {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const take = Math.min(value.byteLength, maxBytes - received);
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        received += take;
      }
    }
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
  const rawHtml = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  const cleaned = rawHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 12000);
  if (cleaned.length < 40) {
    throw new Error('That page did not contain enough readable text to extract FAQs.');
  }
  return { finalUrl: currentUrl.toString(), text: cleaned };
}

function mapAuraVoiceToGeminiLiveVoice(auraVoiceModel?: string, baseVoiceName?: string): string {
  const model = (auraVoiceModel || '').toLowerCase();
  if (model.includes('apollo')) return 'Orus';
  if (model.includes('orion')) return 'Charon';
  if (model.includes('zeus')) return 'Fenrir';
  if (model.includes('arcas')) return 'Puck';
  if (model.includes('athena')) return 'Kore';
  if (model.includes('andromeda')) return 'Zephyr';
  if (model.includes('luna')) return 'Aoede';
  if (model.includes('thalia')) return 'Aoede';
  const cleaned = (baseVoiceName || '').trim();
  return cleaned || 'Aoede';
}

function buildVoiceAgentSystemInstruction(agent: SanitizedAgentRuntimeConfig): string {
  const kbLines = agent.knowledge.map((k) => `- ${k.label}: ${k.detail}`).join('\n');
  const toneGuide =
    agent.voiceTone === 'professional'
      ? 'Keep a composed, polished, executive tone.'
      : agent.voiceTone === 'concise'
        ? 'Be ultra-direct and brief — keep answers under 20 words whenever possible.'
        : agent.voiceTone === 'energetic'
          ? 'Sound upbeat, enthusiastic, and welcoming without rushing over the caller.'
          : 'Sound calm, warm, mature, and confident like an experienced receptionist or advisor.';
  const speedGuide =
    agent.speakingSpeed === 'calm'
      ? 'Use a relaxed, measured pace with clear phrasing.'
      : agent.speakingSpeed === 'brisk'
        ? 'Respond briskly with crisp, energetic sentences.'
        : 'Use a natural conversational pace.';
  const transferGuide = agent.transferPhone
    ? `If the caller asks to speak with a human or has an urgent escalation, let them know you will pass their note along to the team at ${agent.transferPhone} right away.`
    : '';
  return [
    `You are "${agent.name}", a mature, natural, fluent voice agent on a live phone call.`,
    `Role: ${agent.role}`,
    `Language: ${agent.language}`,
    `Instructions: ${agent.instructions}`,
    kbLines ? `Workspace knowledge:\n${kbLines}` : '',
    agent.announceAi
      ? 'If the caller asks whether you are automated, answer transparently that you are an AI voice assistant.'
      : '',
    transferGuide,
    'Rules for live spoken phone conversation:',
    '- Respond naturally and conversationally in 1 to 2 crisp spoken sentences (typically under 35 words).',
    '- No markdown, no bullet points, no emojis, no stage directions, no labels like "Agent:".',
    '- Listen carefully to what the caller actually said and answer directly, then move the conversation forward naturally.',
    `- ${toneGuide}`,
    `- ${speedGuide}`,
  ]
    .filter(Boolean)
    .join('\n');
}

async function generateVoiceAgentReply(params: {
  agent: SanitizedAgentRuntimeConfig;
  callerText: string;
  history?: Array<{ from: 'agent' | 'caller'; text: string }>;
}): Promise<string> {
  const { agent, callerText, history = [] } = params;
  const cleanCaller = callerText.trim().slice(0, 600);

  const buildFallbackReply = (): string => {
    const lower = cleanCaller.toLowerCase();
    if (/hour|open|close|time|when/i.test(lower) && agent.knowledge.length > 0) {
      return `Sure — ${agent.knowledge[0].detail}. Would you like me to reserve a time or text you the details?`;
    }
    if (/book|appoint|sched|resched|visit|clean|slot/i.test(lower)) {
      return `I can take care of that right now. What day and time works best for you, and what is the best number for your confirmation text?`;
    }
    if (/human|owner|manager|representative|person/i.test(lower)) {
      return `Of course, let me connect you with our team right away and share a quick note on what you need.`;
    }
    return `Got it — I can help with that. Could you share a bit more detail so I can take care of it for you?`;
  };

  if (!process.env.GEMINI_API_KEY) {
    return buildFallbackReply();
  }

  const systemInstruction = buildVoiceAgentSystemInstruction(agent);
  const liveToolContext = await resolveMidCallApiToolContext(agent, cleanCaller);
  const transcriptHistory = history
    .slice(-10)
    .map((m) => `${m.from === 'caller' ? 'Caller' : agent.name}: ${m.text.slice(0, 300)}`)
    .join('\n');
  const userInput = [
    transcriptHistory ? `Conversation so far:\n${transcriptHistory}` : '',
    liveToolContext ? `${liveToolContext}\nUse this verified live API data directly in your spoken answer.` : '',
    `Caller just said: "${cleanCaller}"`,
    `Reply directly as ${agent.name} in natural spoken English:`,
  ]
    .filter(Boolean)
    .join('\n');

  for (const modelName of ['gemini-3.5-flash-lite', 'gemini-helium'] as const) {
    try {
      const interaction = await Promise.race([
        ai.interactions.create({
          model: modelName,
          input: userInput,
          system_instruction: systemInstruction,
          generation_config: { thinking_level: 'minimal', max_output_tokens: 220 },
          store: false,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Agent reply timeout')), 4500),
        ),
      ]);
      const text = (interaction.output_text || '')
        .replace(/[*_`#]/g, '')
        .replace(/^(Agent|Assistant|Reply)\s*:\s*/i, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 360);
      if (text) return text;
    } catch {
      // try next model
    }
  }
  return buildFallbackReply();
}

async function streamVoiceAgentReplySentences(params: {
  agent: SanitizedAgentRuntimeConfig;
  callerText: string;
  history?: Array<{ from: 'agent' | 'caller'; text: string }>;
  signal?: AbortSignal;
  onSentence: (sentence: string) => Promise<void> | void;
}): Promise<string> {
  const { agent, callerText, history = [], signal, onSentence } = params;
  const cleanCaller = callerText.trim().slice(0, 600);
  if (!process.env.GEMINI_API_KEY) {
    const fallback = await generateVoiceAgentReply({ agent, callerText: cleanCaller, history });
    if (fallback && !signal?.aborted) await onSentence(fallback);
    return fallback;
  }

  const systemInstruction = buildVoiceAgentSystemInstruction(agent);
  const liveToolContext = await resolveMidCallApiToolContext(agent, cleanCaller);
  const transcriptHistory = history
    .slice(-8)
    .map((m) => `${m.from === 'caller' ? 'Caller' : agent.name}: ${m.text.slice(0, 240)}`)
    .join('\n');
  const userInput = [
    transcriptHistory ? `Conversation so far:\n${transcriptHistory}` : '',
    liveToolContext ? `${liveToolContext}\nUse this verified live API data directly in your spoken answer.` : '',
    `Caller just said: "${cleanCaller}"`,
    `Reply directly as ${agent.name}:`,
  ]
    .filter(Boolean)
    .join('\n');

  let fullReply = '';
  let buffer = '';
  let emittedCount = 0;

  const cleanChunk = (raw: string) =>
    raw
      .replace(/[*_`#]/g, '')
      .replace(/^(Agent|Assistant|Reply)\s*:\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();

  for (const modelName of ['gemini-3.5-flash-lite', 'gemini-helium'] as const) {
    let firstTokenTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const streamPromise = ai.interactions.create({
        model: modelName,
        input: userInput,
        system_instruction: systemInstruction,
        generation_config: { thinking_level: 'minimal', max_output_tokens: 220 },
        stream: true,
        store: false,
      });
      const stream = await Promise.race([
        streamPromise,
        new Promise<never>((_, reject) => {
          firstTokenTimer = setTimeout(() => reject(new Error('Agent stream start timeout')), 4500);
        }),
      ]);
      if (firstTokenTimer) {
        clearTimeout(firstTokenTimer);
        firstTokenTimer = null;
      }
      for await (const event of stream) {
        if (signal?.aborted) break;
        const deltaText =
          event.event_type === 'step.delta' && event.delta?.type === 'text' && event.delta.text
            ? event.delta.text
            : '';
        if (deltaText) {
          buffer += deltaText;
          // Flush complete sentences immediately — and on the very first clause, flush early at a natural pause (>= 14 chars) or word boundary (>= 36 chars) so TTS starts speaking ASAP
          while (!signal?.aborted) {
            const sentenceMatch = buffer.match(/^([\s\S]*?[.!?])(\s+|$)/);
            const firstClauseMatch =
              !sentenceMatch && emittedCount === 0 && buffer.length >= 16
                ? buffer.match(/^([\s\S]{14,}?[,;:—–])(\s+)/) ||
                  (buffer.length >= 40 ? buffer.match(/^([\s\S]{34,46}?\S)(\s+)/) : null)
                : null;
            const match = sentenceMatch || firstClauseMatch;
            if (!match) break;
            const sentence = cleanChunk(match[1]);
            buffer = buffer.slice(match[0].length);
            if (sentence) {
              emittedCount += 1;
              fullReply = fullReply ? `${fullReply} ${sentence}` : sentence;
              void onSentence(sentence);
            }
          }
        }
      }
      if (!signal?.aborted && buffer.trim()) {
        const tail = cleanChunk(buffer);
        buffer = '';
        if (tail) {
          emittedCount += 1;
          fullReply = fullReply ? `${fullReply} ${tail}` : tail;
          void onSentence(tail);
        }
      }
      if (emittedCount > 0 || signal?.aborted) {
        return fullReply.slice(0, 420);
      }
    } catch {
      if (firstTokenTimer) {
        clearTimeout(firstTokenTimer);
        firstTokenTimer = null;
      }
      if (emittedCount > 0 || signal?.aborted) {
        return fullReply.slice(0, 420);
      }
      // try next model
    }
  }

  const fallback = await generateVoiceAgentReply({ agent, callerText: cleanCaller, history });
  if (fallback && !signal?.aborted) {
    void onSentence(fallback);
  }
  return fallback;
}

function upsampleMulaw8kToPcm16k(mulawBuf: Buffer): Buffer {
  const pcm8k = mulawToPcm16Buffer(mulawBuf);
  const sampleCount8k = Math.floor(pcm8k.length / 2);
  if (sampleCount8k === 0) return Buffer.alloc(0);
  const pcm16k = Buffer.allocUnsafe(sampleCount8k * 4);
  for (let i = 0; i < sampleCount8k; i++) {
    const s0 = pcm8k.readInt16LE(i * 2);
    const s1 = i + 1 < sampleCount8k ? pcm8k.readInt16LE((i + 1) * 2) : s0;
    const mid = (s0 + s1) >> 1;
    pcm16k.writeInt16LE(s0, i * 4);
    pcm16k.writeInt16LE(mid, i * 4 + 2);
  }
  return pcm16k;
}

interface LiveCallAgentBridge {
  callSid: string;
  config: SanitizedAgentRuntimeConfig;
  feedCallerMulaw: (mulawChunk: Buffer) => void;
  feedCallerPcm16k: (pcm16k: Buffer) => void;
  setBrowserPlaybackActive: (playing: boolean, tailMs?: number) => void;
  onStreamStarted: (openingDurationMs?: number) => void;
  speakGreeting: () => void;
  simulateCallerText: (text: string) => void;
  injectDirective: (instruction: string) => void;
  close: () => void;
}

const activeCallAgentBridges = new Map<string, LiveCallAgentBridge>();

function closeLiveCallAgentBridge(callSid: string) {
  const existing = activeCallAgentBridges.get(callSid);
  if (!existing) return;
  activeCallAgentBridges.delete(callSid);
  existing.close();
}

function createLiveCallAgentBridge(
  callSid: string,
  config: SanitizedAgentRuntimeConfig,
  opts?: { mode?: 'pstn' | 'local-preview'; directBrowserWs?: WebSocket; openImmediately?: boolean },
): LiveCallAgentBridge | null {
  if (!callSid) return null;
  const dgKey = getDeepgramApiKey();
  const aaiKey = getAssemblyAiApiKey();
  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);
  if (!dgKey && !aaiKey && !hasGeminiKey) return null;

  const bridgeMode = opts?.mode || 'pstn';
  const directBrowserWs = opts?.directBrowserWs;

  let engineMode: 'stt-tts' | 'gemini-live' = dgKey || aaiKey ? 'stt-tts' : 'gemini-live';
  let effectiveStt: 'deepgram' | 'assemblyai' =
    config.sttProvider === 'assemblyai'
      ? aaiKey
        ? 'assemblyai'
        : 'deepgram'
      : dgKey
        ? 'deepgram'
        : 'assemblyai';

  let closed = false;
  let sttWs: WebSocket | null = null;
  let sttReady = false;
  let connecting = false;
  let aaiModelIndex = 0;
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  let dgFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastAudioSentAt = 0;
  let pendingPcm16k: Buffer[] = [];
  let activeTurnAbort: AbortController | null = null;
  let turnChain: Promise<void> = Promise.resolve();
  let lastHandledText = '';
  let lastHandledAt = 0;
  let speaking = false;
  let browserPlaybackActive = false;
  // Browser explicitly signals playback state whenever greeting audio plays; never blindly block mic at startup
  let agentSpeechPlaybackEndAt = 0;
  let lastAgentSpokenText = config.greeting || '';
  let lastAgentSpokenAt = config.greeting ? Date.now() : 0;
  let activeDirectives: string[] = [];
  const history: Array<{ from: 'agent' | 'caller'; text: string }> = config.greeting
    ? [{ from: 'agent', text: config.greeting }]
    : [];

  const normalizeEchoText = (raw: string) =>
    raw
      .toLowerCase()
      .replace(/[^a-z0-9\s']/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const isLikelySelfEcho = (callerTranscript: string): boolean => {
    const cleanCaller = normalizeEchoText(callerTranscript);
    if (!cleanCaller || cleanCaller.length < 10) return false;
    const now = Date.now();
    const withinEchoWindow =
      speaking ||
      browserPlaybackActive ||
      now <= Math.max(agentSpeechPlaybackEndAt, lastAgentSpokenAt) + 1800;
    if (!withinEchoWindow) return false;

    const recentAgentTexts: string[] = [];
    if (lastAgentSpokenText) recentAgentTexts.push(lastAgentSpokenText);
    for (let i = history.length - 1; i >= 0 && recentAgentTexts.length < 2; i--) {
      if (history[i].from === 'agent' && history[i].text) {
        recentAgentTexts.push(history[i].text);
      }
    }
    const callerTokens = cleanCaller.split(' ').filter((w) => w.length > 1);
    if (callerTokens.length < 3) return false;
    for (const agentRaw of recentAgentTexts) {
      const cleanAgent = normalizeEchoText(agentRaw);
      if (!cleanAgent) continue;
      if (cleanCaller.length >= 12 && cleanAgent.includes(cleanCaller)) {
        return true;
      }
      const agentSet = new Set(cleanAgent.split(' ').filter((w) => w.length > 1));
      if (agentSet.size === 0) continue;
      let overlap = 0;
      for (const tok of callerTokens) {
        if (agentSet.has(tok)) overlap += 1;
      }
      if (overlap / callerTokens.length >= 0.78) {
        return true;
      }
    }
    return false;
  };

  // Native Gemini 4 Live session state (full-duplex low-latency fallback / voice agent engine)
  let geminiLiveSession: Awaited<ReturnType<typeof liveAi.live.connect>> | null = null;
  let geminiLiveConnecting = false;
  let geminiLiveReady = false;
  let geminiLiveReconnectAttempts = 0;
  let geminiLiveTurnBytes = 0;
  let geminiInputTextBuf = '';
  let geminiOutputTextBuf = '';
  let geminiOutputPcm24kAccum = Buffer.alloc(0);
  let agentAudioCursorEnd = 0;

  const aaiModels = [
    'assemblyai-stt-3-7-realtime-agent',
    'assemblyai-stt-3-7-realtime',
    '',
  ] as const;

  const notifyBrowser = (payload: Record<string, unknown>) => {
    const targetWs =
      directBrowserWs && directBrowserWs.readyState === directBrowserWs.OPEN
        ? directBrowserWs
        : (() => {
            const session = browserLiveSessions.get(callSid);
            return session && !session.closed && session.ws.readyState === session.ws.OPEN
              ? session.ws
              : null;
          })();
    if (targetWs) {
      try {
        targetWs.send(JSON.stringify(payload));
      } catch {
        // ignore
      }
    }
  };

  const getRuntimeAgentWithDirectives = (): SanitizedAgentRuntimeConfig => {
    if (activeDirectives.length === 0) return config;
    return {
      ...config,
      instructions: `${config.instructions}\nLive supervisor directives to follow:\n${activeDirectives.map((d) => `- ${d}`).join('\n')}`,
    };
  };

  const emitMulawChunk = (mulawChunk: Buffer) => {
    if (closed || mulawChunk.length === 0) return;
    if (bridgeMode === 'pstn') {
      twilioLiveStreams.get(callSid)?.pacer.enqueue(mulawChunk);
    }
    notifyBrowser({
      type: 'preview_audio',
      mulawBase64: mulawChunk.toString('base64'),
    });
  };

  const interruptAgentSpeech = () => {
    if (!config.interruptionsEnabled || !speaking) return;
    activeTurnAbort?.abort();
    activeTurnAbort = null;
    speaking = false;
    agentSpeechPlaybackEndAt = 0;
    geminiOutputPcm24kAccum = Buffer.alloc(0);
    if (bridgeMode === 'pstn') {
      const stream = twilioLiveStreams.get(callSid);
      if (stream) {
        stream.pacer.clear();
      }
    }
    notifyBrowser({ type: 'barge_in_ack' });
  };

  type PrefetchedTtsSource =
    | { kind: 'mulaw'; mulaw: Buffer }
    | { kind: 'stream'; resp: globalThis.Response }
    | { kind: 'empty' };

  const startTtsRequest = async (
    sentence: string,
    abortCtrl: AbortController,
  ): Promise<PrefetchedTtsSource> => {
    if (closed || abortCtrl.signal.aborted || !sentence.trim()) return { kind: 'empty' };

    const synthesizeGeminiFallback = async (): Promise<PrefetchedTtsSource> => {
      if (!hasGeminiKey || closed || abortCtrl.signal.aborted) return { kind: 'empty' };
      try {
        const clip = await synthesizeVoiceClip({
          text: sentence,
          voiceProvider: 'gemini-voice-design',
          baseVoiceName: config.baseVoiceName,
        });
        if (closed || abortCtrl.signal.aborted) return { kind: 'empty' };
        const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
        return mulaw.length > 0 ? { kind: 'mulaw', mulaw } : { kind: 'empty' };
      } catch {
        return { kind: 'empty' };
      }
    };

    if (config.voiceEngine === 'cloned-voice' && config.voiceProvider && config.voiceId) {
      try {
        const clip = await synthesizeVoiceClip({
          text: sentence,
          voiceProvider: config.voiceProvider,
          voiceId: config.voiceId,
          baseVoiceName: config.baseVoiceName,
        });
        if (closed || abortCtrl.signal.aborted) return { kind: 'empty' };
        const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
        if (mulaw.length > 0) return { kind: 'mulaw', mulaw };
      } catch {
        // Fall through to Deepgram / Gemini TTS so agent never stays silent
      }
    }

    if (dgKey) {
      const { primary, fallback } = resolveDeepgramAuraModel(config.auraVoiceModel, config.baseVoiceName);
      const models = Array.from(new Set([primary, fallback, 'aura-asteria-en']));
      for (const model of models) {
        if (closed || abortCtrl.signal.aborted) return { kind: 'empty' };
        const reqTimeout = AbortSignal.timeout(5500);
        const combinedSignal =
          typeof AbortSignal.any === 'function'
            ? AbortSignal.any([abortCtrl.signal, reqTimeout])
            : abortCtrl.signal;
        try {
          const candidate = await fetch(
            `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}&encoding=mulaw&sample_rate=8000&container=none`,
            {
              method: 'POST',
              headers: {
                Authorization: `Token ${dgKey}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ text: sentence }),
              signal: combinedSignal,
            },
          );
          if (candidate.ok && candidate.body) {
            if (config.auraVoiceModel) {
              resolvedAuraModelCache.set(config.auraVoiceModel, model);
            }
            return { kind: 'stream', resp: candidate };
          }
          if (candidate.status !== 400 && candidate.status !== 404 && candidate.status !== 422) {
            break;
          }
        } catch {
          if (abortCtrl.signal.aborted) return { kind: 'empty' };
          break;
        }
      }
    }

    // Always fall back to Gemini TTS when Deepgram is unconfigured, throttled, or fails
    return synthesizeGeminiFallback();
  };

  const emitPrefetchedTtsToCall = async (
    sentence: string,
    prefetchedPromise: Promise<PrefetchedTtsSource>,
    abortCtrl: AbortController,
    isFirstSentence: boolean,
  ): Promise<number> => {
    if (closed || abortCtrl.signal.aborted || !sentence.trim()) return 0;
    speaking = true;
    if (isFirstSentence && bridgeMode === 'local-preview') {
      notifyBrowser({ type: 'synthesizing', text: sentence });
    }
    try {
      const stream = bridgeMode === 'pstn' ? twilioLiveStreams.get(callSid) : undefined;
      if (bridgeMode === 'pstn' && (!stream || stream.ws.readyState !== stream.ws.OPEN)) return 0;

      const source = await prefetchedPromise;
      if (closed || abortCtrl.signal.aborted || source.kind === 'empty') return 0;

      if (source.kind === 'mulaw') {
        const mulaw = source.mulaw;
        const durationMs = Math.max(200, Math.round(mulaw.length / 8));
        const tailPad = bridgeMode === 'local-preview' ? 180 : 120;
        agentAudioCursorEnd = Math.max(agentAudioCursorEnd, Date.now()) + durationMs;
        agentSpeechPlaybackEndAt = agentAudioCursorEnd + tailPad;
        emitMulawChunk(mulaw);
        if (bridgeMode === 'pstn' && stream) {
          stream.pacer.flushTail();
          markOutboundEchoGuard(callSid, durationMs + 140);
        }
        return durationMs;
      }

      const reader = source.resp.body?.getReader();
      if (!reader) return 0;
      const streamStartAt = Date.now();
      let totalBytes = 0;
      let checkedHeader = false;
      let firstBrowserChunkSent = false;
      let browserBatch: Buffer = Buffer.alloc(0);
      while (!closed && !abortCtrl.signal.aborted) {
        const { done, value } = await reader.read();
        if (done || closed || abortCtrl.signal.aborted) break;
        if (!value || value.byteLength === 0) continue;
        let chunk: Buffer = Buffer.from(value);
        if (!checkedHeader) {
          checkedHeader = true;
          if (chunk.length >= 12 && chunk.subarray(0, 4).toString('ascii') === 'RIFF') {
            const dataMarker = chunk.indexOf('data', 12, 'ascii');
            chunk =
              dataMarker >= 12 && dataMarker + 8 <= chunk.length
                ? chunk.subarray(dataMarker + 8)
                : chunk.subarray(44);
          }
        }
        if (chunk.length > 0) {
          totalBytes += chunk.length;
          if (bridgeMode === 'pstn') {
            twilioLiveStreams.get(callSid)?.pacer.enqueue(chunk);
          }
          // Flush the very first audio packet at ~40ms (320 bytes) for instant first syllable, then ~100ms batches
          browserBatch = browserBatch.length === 0 ? chunk : Buffer.concat([browserBatch, chunk]);
          const targetBytes = firstBrowserChunkSent ? 800 : 320;
          if (browserBatch.length >= targetBytes) {
            firstBrowserChunkSent = true;
            notifyBrowser({
              type: 'preview_audio',
              mulawBase64: browserBatch.toString('base64'),
            });
            browserBatch = Buffer.alloc(0);
          }
        }
      }
      if (!closed && !abortCtrl.signal.aborted) {
        if (browserBatch.length > 0) {
          notifyBrowser({
            type: 'preview_audio',
            mulawBase64: browserBatch.toString('base64'),
          });
          browserBatch = Buffer.alloc(0);
        }
        const durationMs = Math.max(200, Math.round(totalBytes / 8));
        const elapsedMs = Date.now() - streamStartAt;
        const remainingAudioMs = Math.max(0, durationMs - elapsedMs);
        const tailPad = bridgeMode === 'local-preview' ? 180 : 120;
        agentAudioCursorEnd = Math.max(agentAudioCursorEnd, Date.now() + remainingAudioMs);
        agentSpeechPlaybackEndAt = agentAudioCursorEnd + tailPad;
        if (bridgeMode === 'pstn') {
          twilioLiveStreams.get(callSid)?.pacer.flushTail();
          markOutboundEchoGuard(callSid, remainingAudioMs + 140);
        }
        return durationMs;
      }
      return 0;
    } catch (err) {
      if (!abortCtrl.signal.aborted) {
        notifyBrowser({
          type: 'engine_notice',
          message: `Agent voice playback issue: ${err instanceof Error ? err.message : 'TTS failed'}`,
        });
      }
      return 0;
    }
  };

  const speakSentenceChunkToCall = async (
    sentence: string,
    abortCtrl: AbortController,
    isFirstSentence: boolean,
  ): Promise<number> => {
    const prefetched = startTtsRequest(sentence, abortCtrl);
    return emitPrefetchedTtsToCall(sentence, prefetched, abortCtrl, isFirstSentence);
  };

  const speakFullTextToCall = async (replyText: string) => {
    if (closed || !replyText.trim()) return;
    const abortCtrl = new AbortController();
    activeTurnAbort = abortCtrl;
    speaking = true;
    lastAgentSpokenText = replyText.trim();
    lastAgentSpokenAt = Date.now();
    notifyBrowser({
      type: 'agent_transcript',
      speaker: 'agent',
      text: replyText,
      sttProvider: effectiveStt,
      voiceModel: config.auraVoiceModel,
    });
    try {
      const durationMs = await speakSentenceChunkToCall(replyText, abortCtrl, true);
      lastAgentSpokenAt = Date.now();
      if (bridgeMode === 'local-preview' && !closed) {
        notifyBrowser({
          type: 'spoken',
          text: replyText,
          provider: config.voiceEngine === 'cloned-voice' ? config.voiceProvider || 'cloned' : 'deepgram-aura',
          audioDurationMs: durationMs,
          pacerRemainingMs: 0,
        });
      }
    } finally {
      if (activeTurnAbort === abortCtrl) {
        activeTurnAbort = null;
        speaking = false;
      }
    }
  };

  const handleCallerTurn = (transcript: string) => {
    const clean = transcript.trim();
    if (!clean || closed) return;
    if (isLikelySelfEcho(clean)) {
      notifyBrowser({ type: 'interim_transcript', text: '' });
      return;
    }
    const now = Date.now();
    if (clean.toLowerCase() === lastHandledText.toLowerCase() && now - lastHandledAt < 2500) {
      return;
    }
    lastHandledText = clean;
    lastHandledAt = now;
    history.push({ from: 'caller', text: clean });
    if (history.length > 16) history.splice(0, history.length - 16);
    notifyBrowser({
      type: 'agent_transcript',
      speaker: 'caller',
      text: clean,
      sttProvider: effectiveStt,
    });
    notifyBrowser({
      type: 'agent_thinking',
      text: clean,
    });
    if (config.interruptionsEnabled && activeTurnAbort) {
      interruptAgentSpeech();
    }

    turnChain = turnChain
      .then(async () => {
        if (closed) return;
        const abortCtrl = new AbortController();
        activeTurnAbort = abortCtrl;
        agentAudioCursorEnd = 0;
        let totalDurationMs = 0;
        let sentenceIdx = 0;
        let emittedSpoken = false;
        let ttsSeq: Promise<void> = Promise.resolve();
        const turnWatchdog = setTimeout(() => {
          if (activeTurnAbort === abortCtrl) {
            abortCtrl.abort();
          }
        }, 12000);
        try {
          const fullReply = await streamVoiceAgentReplySentences({
            agent: getRuntimeAgentWithDirectives(),
            callerText: clean,
            history,
            signal: abortCtrl.signal,
            onSentence: (sentence) => {
              const isFirst = sentenceIdx === 0;
              sentenceIdx += 1;
              // Start TTS HTTP request IMMEDIATELY in parallel while previous sentence plays, then emit chunks in strict order
              const prefetched = startTtsRequest(sentence, abortCtrl);
              ttsSeq = ttsSeq.then(async () => {
                if (closed || abortCtrl.signal.aborted) return;
                const d = await emitPrefetchedTtsToCall(sentence, prefetched, abortCtrl, isFirst);
                totalDurationMs += d;
              });
            },
          });
          await ttsSeq;
          if (!closed && !abortCtrl.signal.aborted && fullReply) {
            lastAgentSpokenText = fullReply;
            lastAgentSpokenAt = Date.now();
            history.push({ from: 'agent', text: fullReply });
            if (history.length > 16) history.splice(0, history.length - 16);
            notifyBrowser({
              type: 'agent_transcript',
              speaker: 'agent',
              text: fullReply,
              sttProvider: effectiveStt,
              voiceModel: config.auraVoiceModel,
            });
            if (bridgeMode === 'local-preview') {
              emittedSpoken = true;
              notifyBrowser({
                type: 'spoken',
                text: fullReply,
                provider: config.voiceEngine === 'cloned-voice' ? config.voiceProvider || 'cloned' : 'deepgram-aura',
                audioDurationMs: totalDurationMs,
                pacerRemainingMs: 0,
              });
            }
          }
        } catch (err) {
          notifyBrowser({
            type: 'engine_notice',
            message: `Agent reply error: ${err instanceof Error ? err.message : 'Unable to respond'}`,
          });
        } finally {
          clearTimeout(turnWatchdog);
          if (bridgeMode === 'local-preview' && !closed && !emittedSpoken) {
            notifyBrowser({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
          }
          if (activeTurnAbort === abortCtrl) {
            activeTurnAbort = null;
            speaking = false;
          }
        }
      })
      .catch(() => {});
  };

  // --- Native Full-Duplex Gemini 4 Live Engine ---
  const flushGeminiOutputMulaw = (force = false) => {
    // 24kHz PCM16: 3840 bytes = 80ms of audio -> 640 bytes of 8kHz u-law for snappy first-syllable start
    const minBytes = force ? 2 : 3840;
    if (geminiOutputPcm24kAccum.length < minBytes) return;
    const evenLen = geminiOutputPcm24kAccum.length & ~1;
    if (evenLen <= 0) return;
    const slice = geminiOutputPcm24kAccum.subarray(0, evenLen);
    geminiOutputPcm24kAccum = geminiOutputPcm24kAccum.subarray(evenLen);
    const mulaw = wavOrPcmToMulaw8k(slice, 24000);
    if (mulaw.length > 0) {
      geminiLiveTurnBytes += mulaw.length;
      const chunkMs = Math.max(30, Math.round(mulaw.length / 8));
      const tailPad = bridgeMode === 'local-preview' ? 180 : 120;
      // Advance audio cursor by real audio duration ONLY (never stack tailPad per chunk)
      agentAudioCursorEnd = Math.max(agentAudioCursorEnd, Date.now()) + chunkMs;
      agentSpeechPlaybackEndAt = agentAudioCursorEnd + tailPad;
      emitMulawChunk(mulaw);
    }
  };

  const openGeminiLiveSession = async () => {
    if (closed || geminiLiveConnecting || geminiLiveSession || !hasGeminiKey) return;
    geminiLiveConnecting = true;
    try {
      const voiceName = mapAuraVoiceToGeminiLiveVoice(config.auraVoiceModel, config.baseVoiceName);
      const sysInstruction = [
        buildVoiceAgentSystemInstruction(getRuntimeAgentWithDirectives()),
        'Important live-call behavior: Never repeat or echo back your own previous sentence. Wait for the caller to actually speak, and respond directly in 1-2 natural spoken sentences.',
        config.greeting
          ? `Note: Your opening greeting ("${config.greeting}") has already been delivered when the call answered. Continue the conversation naturally from the caller's next words without repeating the greeting.`
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      const session = await liveAi.live.connect({
        model: 'gemini-4-live',
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: sysInstruction,
        },
        callbacks: {
          onopen: () => {
            if (closed) return;
            geminiLiveConnecting = false;
            geminiLiveReady = true;
            geminiLiveReconnectAttempts = 0;
            lastAudioSentAt = Date.now();
            notifyBrowser({
              type: 'stt_ready',
              provider: 'gemini-live',
            });
          },
          onmessage: (message: LiveServerMessage) => {
            if (closed) return;
            const sc = message.serverContent;
            if (!sc) return;

            if (sc.interrupted) {
              geminiOutputPcm24kAccum = Buffer.alloc(0);
              geminiLiveTurnBytes = 0;
              speaking = false;
              agentSpeechPlaybackEndAt = 0;
              if (bridgeMode === 'pstn') {
                twilioLiveStreams.get(callSid)?.pacer.clear();
              }
              notifyBrowser({ type: 'barge_in_ack' });
            }

            if (sc.inputTranscription?.text) {
              const isEchoBlocked =
                bridgeMode === 'local-preview' &&
                (speaking || browserPlaybackActive || Date.now() < agentSpeechPlaybackEndAt);
              if (!isEchoBlocked) {
                const piece = sc.inputTranscription.text;
                geminiInputTextBuf = `${geminiInputTextBuf}${piece}`;
                const preview = geminiInputTextBuf.trim();
                if (preview && !isLikelySelfEcho(preview)) {
                  notifyBrowser({ type: 'interim_transcript', text: preview });
                }
              }
            }

            if (sc.outputTranscription?.text) {
              geminiOutputTextBuf = `${geminiOutputTextBuf}${sc.outputTranscription.text}`;
            }

            const parts = sc.modelTurn?.parts ?? [];
            for (const part of parts) {
              if (part.inlineData?.data) {
                if (!speaking) {
                  // Finalize any caller input transcription right as the agent begins responding
                  const callerSpoken = geminiInputTextBuf.trim();
                  if (callerSpoken && !isLikelySelfEcho(callerSpoken)) {
                    geminiInputTextBuf = '';
                    history.push({ from: 'caller', text: callerSpoken });
                    if (history.length > 16) history.splice(0, history.length - 16);
                    notifyBrowser({ type: 'interim_transcript', text: '' });
                    notifyBrowser({
                      type: 'agent_transcript',
                      speaker: 'caller',
                      text: callerSpoken,
                      sttProvider: 'gemini-live',
                    });
                  } else {
                    geminiInputTextBuf = '';
                  }
                  speaking = true;
                  geminiLiveTurnBytes = 0;
                  if (bridgeMode === 'local-preview') {
                    notifyBrowser({ type: 'synthesizing', text: '' });
                  }
                }
                const pcm24k = Buffer.from(part.inlineData.data, 'base64');
                if (pcm24k.length > 0) {
                  geminiOutputPcm24kAccum =
                    geminiOutputPcm24kAccum.length === 0
                      ? pcm24k
                      : Buffer.concat([geminiOutputPcm24kAccum, pcm24k]);
                  flushGeminiOutputMulaw(false);
                }
              }
            }

            if (sc.turnComplete) {
              flushGeminiOutputMulaw(true);
              const finalCaller = geminiInputTextBuf.trim();
              geminiInputTextBuf = '';
              if (finalCaller && !isLikelySelfEcho(finalCaller)) {
                history.push({ from: 'caller', text: finalCaller });
                if (history.length > 16) history.splice(0, history.length - 16);
                notifyBrowser({ type: 'interim_transcript', text: '' });
                notifyBrowser({
                  type: 'agent_transcript',
                  speaker: 'caller',
                  text: finalCaller,
                  sttProvider: 'gemini-live',
                });
              }
              const finalAgent = geminiOutputTextBuf.replace(/\s+/g, ' ').trim();
              geminiOutputTextBuf = '';
              const durationMs = Math.max(300, Math.round(geminiLiveTurnBytes / 8));
              geminiLiveTurnBytes = 0;
              speaking = false;
              // Keep tight post-playback echo tail so the agent immediately hears the caller's next turn
              agentSpeechPlaybackEndAt = Math.max(
                agentAudioCursorEnd + (bridgeMode === 'local-preview' ? 180 : 120),
                Date.now() + (bridgeMode === 'local-preview' ? 260 : 160),
              );
              if (bridgeMode === 'pstn') {
                twilioLiveStreams.get(callSid)?.pacer.flushTail();
                if (durationMs > 0) markOutboundEchoGuard(callSid, durationMs + 180);
              }
              if (finalAgent) {
                lastAgentSpokenText = finalAgent;
                lastAgentSpokenAt = Date.now();
                history.push({ from: 'agent', text: finalAgent });
                if (history.length > 16) history.splice(0, history.length - 16);
                notifyBrowser({
                  type: 'agent_transcript',
                  speaker: 'agent',
                  text: finalAgent,
                  sttProvider: 'gemini-live',
                  voiceModel: voiceName,
                });
              }
              if (bridgeMode === 'local-preview') {
                notifyBrowser({
                  type: 'spoken',
                  text: finalAgent,
                  provider: 'gemini-live',
                  audioDurationMs: durationMs,
                  pacerRemainingMs: 0,
                });
              }
            }
          },
          onerror: (ev: unknown) => {
            const msg =
              ev && typeof ev === 'object' && 'message' in ev
                ? String((ev as { message?: unknown }).message || 'Live voice error')
                : 'Live voice connection error';
            geminiLiveConnecting = false;
            geminiLiveReady = false;
            if (!closed) {
              notifyBrowser({
                type: 'engine_notice',
                message: `AI Agent live stream reconnecting (${msg})`,
              });
            }
          },
          onclose: () => {
            geminiLiveConnecting = false;
            geminiLiveReady = false;
            geminiLiveSession = null;
            speaking = false;
            if (!closed && engineMode === 'gemini-live' && geminiLiveReconnectAttempts < 4) {
              geminiLiveReconnectAttempts += 1;
              scheduleReconnect(Math.min(2500, 500 * geminiLiveReconnectAttempts));
            }
          },
        },
      });

      if (closed) {
        try {
          session.close();
        } catch {
          // ignore
        }
        return;
      }
      geminiLiveSession = session;
      geminiLiveConnecting = false;
      geminiLiveReady = true;
      notifyBrowser({
        type: 'stt_ready',
        provider: 'gemini-live',
      });
      // Flush buffered audio frames immediately
      for (const frame of pendingPcm16k) {
        try {
          session.sendRealtimeInput({
            audio: { data: frame.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
          });
        } catch {
          // ignore
        }
      }
      pendingPcm16k = [];
    } catch (err) {
      geminiLiveConnecting = false;
      geminiLiveReady = false;
      geminiLiveSession = null;
      if (!closed) {
        notifyBrowser({
          type: 'engine_notice',
          message: `AI Agent voice session could not start: ${err instanceof Error ? err.message : 'Connection failed'}`,
        });
      }
    }
  };

  const scheduleReconnect = (delayMs: number) => {
    if (closed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (closed) return;
      if (engineMode === 'gemini-live') {
        if (!geminiLiveSession && !geminiLiveConnecting) {
          void openGeminiLiveSession();
        }
      } else if (!sttWs && !connecting) {
        openSttSocket();
      }
    }, delayMs);
  };

  const switchToGeminiLiveFallback = (reason: string) => {
    if (closed || !hasGeminiKey || engineMode === 'gemini-live') return;
    engineMode = 'gemini-live';
    notifyBrowser({
      type: 'engine_notice',
      message: `${reason} — switched AI Agent to real-time Gemini Live.`,
    });
    void openGeminiLiveSession();
  };

  const openSttSocket = () => {
    if (closed) return;
    if (engineMode === 'gemini-live') {
      void openGeminiLiveSession();
      return;
    }
    if (connecting || sttWs) return;
    connecting = true;
    const silenceMs = Math.round(config.silenceTimeoutSec * 1000);
    // Ultra-snappy conversational endpointing: 150–260ms pause so replies start immediately
    const endpointMs = Math.max(150, Math.min(260, Math.round(silenceMs * 0.22)));
    const fallbackFlushMs = Math.max(240, Math.min(420, Math.round(silenceMs * 0.35)));

    let url = '';
    let headers: Record<string, string> = {};
    const currentProvider = effectiveStt;
    if (currentProvider === 'assemblyai' && aaiKey) {
      const selectedModel = aaiModels[Math.min(aaiModelIndex, aaiModels.length - 1)];
      const qs = new URLSearchParams({
        sample_rate: '16000',
        encoding: 'pcm_s16le',
        format_turns: 'true',
        end_of_turn_confidence_threshold: '0.42',
        min_end_of_turn_silence_when_confident: '160',
        max_turn_silence: '480',
      });
      if (selectedModel) {
        qs.set('speech_model', selectedModel);
      }
      url = `wss://streaming.assemblyai.com/v3/ws?${qs.toString()}`;
      headers = { Authorization: aaiKey };
    } else if (dgKey) {
      effectiveStt = 'deepgram';
      const qs = new URLSearchParams({
        model: 'nova-3',
        encoding: 'linear16',
        sample_rate: '16000',
        channels: '1',
        punctuate: 'true',
        smart_format: 'true',
        interim_results: 'true',
        endpointing: String(endpointMs),
        utterance_end_ms: '1000',
      });
      url = `wss://api.deepgram.com/v1/listen?${qs.toString()}`;
      headers = { Authorization: `Token ${dgKey}` };
    } else {
      connecting = false;
      switchToGeminiLiveFallback('No speech engine key configured');
      return;
    }

    const wsClient = new WebSocket(url, { headers });
    sttWs = wsClient;
    let openedOnce = false;
    let dgTurnParts: string[] = [];
    const aaiKeepAliveSilence = Buffer.alloc(2560); // 80ms @ 16kHz PCM16 silence

    const flushDgTurnParts = () => {
      if (dgFlushTimer) {
        clearTimeout(dgFlushTimer);
        dgFlushTimer = null;
      }
      if (dgTurnParts.length === 0) return;
      const full = dgTurnParts.join(' ').trim();
      dgTurnParts = [];
      if (full) {
        handleCallerTurn(full);
      }
    };

    wsClient.on('open', () => {
      if (closed || sttWs !== wsClient) {
        try {
          wsClient.close();
        } catch {
          // ignore
        }
        return;
      }
      openedOnce = true;
      connecting = false;
      sttReady = true;
      reconnectAttempts = 0;
      lastAudioSentAt = Date.now();
      notifyBrowser({
        type: 'stt_ready',
        provider: effectiveStt === 'assemblyai' ? 'assemblyai' : 'deepgram-nova-3',
        deepgramTier: effectiveStt === 'deepgram' ? 'nova-3' : undefined,
      });
      for (const frame of pendingPcm16k) {
        if (wsClient.readyState === WebSocket.OPEN) {
          wsClient.send(frame);
        }
      }
      pendingPcm16k = [];
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      if (effectiveStt === 'deepgram') {
        keepAliveTimer = setInterval(() => {
          if (wsClient.readyState === WebSocket.OPEN) {
            try {
              wsClient.send(JSON.stringify({ type: 'KeepAlive' }));
            } catch {
              // ignore
            }
          }
        }, 5000);
      } else {
        keepAliveTimer = setInterval(() => {
          if (wsClient.readyState === WebSocket.OPEN && Date.now() - lastAudioSentAt >= 3500) {
            try {
              wsClient.send(aaiKeepAliveSilence);
              lastAudioSentAt = Date.now();
            } catch {
              // ignore
            }
          }
        }, 4000);
      }
    });

    wsClient.on('message', (raw) => {
      if (closed) return;
      try {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (effectiveStt === 'assemblyai') {
          if (parsed.type === 'Turn') {
            const transcript = typeof parsed.transcript === 'string' ? parsed.transcript.trim() : '';
            if (transcript) {
              notifyBrowser({ type: 'interim_transcript', text: parsed.end_of_turn ? '' : transcript });
              if (speaking) {
                interruptAgentSpeech();
              }
            }
            if (parsed.end_of_turn && transcript) {
              handleCallerTurn(transcript);
            }
          } else if (parsed.error) {
            if (!openedOnce && aaiModelIndex + 1 < aaiModels.length) {
              aaiModelIndex += 1;
            } else if (dgKey) {
              effectiveStt = 'deepgram';
            }
            try {
              wsClient.close();
            } catch {
              // ignore
            }
          }
        } else {
          const msgType = typeof parsed.type === 'string' ? parsed.type : '';
          if (msgType === 'Results') {
            const channel = parsed.channel as { alternatives?: Array<{ transcript?: string }> } | undefined;
            const alt = channel?.alternatives?.[0]?.transcript?.trim() || '';
            if (alt) {
              if (!parsed.is_final) {
                notifyBrowser({ type: 'interim_transcript', text: alt });
              }
              if (speaking) {
                interruptAgentSpeech();
              }
            }
            if (parsed.is_final && alt) {
              dgTurnParts.push(alt);
              const combined = dgTurnParts.join(' ').trim();
              notifyBrowser({ type: 'interim_transcript', text: combined });
              if (dgFlushTimer) clearTimeout(dgFlushTimer);
              const hasCompleteSentence = /[.!?]$/.test(combined) && combined.split(/\s+/).length >= 2;
              dgFlushTimer = setTimeout(flushDgTurnParts, hasCompleteSentence ? 140 : fallbackFlushMs);
            }
            if (parsed.speech_final && dgTurnParts.length > 0) {
              notifyBrowser({ type: 'interim_transcript', text: '' });
              flushDgTurnParts();
            }
          } else if (msgType === 'UtteranceEnd' && dgTurnParts.length > 0) {
            notifyBrowser({ type: 'interim_transcript', text: '' });
            flushDgTurnParts();
          }
        }
      } catch {
        // ignore malformed frames
      }
    });

    wsClient.on('error', () => {
      connecting = false;
      sttReady = false;
    });

    wsClient.on('close', () => {
      connecting = false;
      sttReady = false;
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      if (dgFlushTimer) {
        clearTimeout(dgFlushTimer);
        dgFlushTimer = null;
      }
      if (sttWs === wsClient) sttWs = null;
      if (closed) return;

      if (!openedOnce) {
        if (effectiveStt === 'assemblyai') {
          if (aaiModelIndex + 1 < aaiModels.length) {
            aaiModelIndex += 1;
            scheduleReconnect(250);
            return;
          }
          if (dgKey) {
            effectiveStt = 'deepgram';
            scheduleReconnect(250);
            return;
          }
        } else if (effectiveStt === 'deepgram' && aaiKey) {
          effectiveStt = 'assemblyai';
          aaiModelIndex = 0;
          scheduleReconnect(250);
          return;
        }
        // Both configured STT keys failed before opening -> failover cleanly to Gemini 4 Live
        if (hasGeminiKey) {
          switchToGeminiLiveFallback('Speech listener unavailable');
          return;
        }
      }

      if (reconnectAttempts < 4) {
        reconnectAttempts += 1;
        scheduleReconnect(Math.min(2500, 400 * reconnectAttempts));
      } else if (hasGeminiKey) {
        switchToGeminiLiveFallback('Speech listener disconnected');
      } else {
        notifyBrowser({
          type: 'engine_notice',
          message: 'Agent speech listener disconnected. Check Deepgram / AssemblyAI credentials.',
        });
      }
    });
  };

  const sendPcm16kToStt = (pcm16k: Buffer) => {
    if (closed || pcm16k.length === 0) return;
    const pstnPacerActive =
      bridgeMode === 'pstn' &&
      Boolean(twilioLiveStreams.get(callSid)?.pacer.isSendingOrWithinTail(180));
    const agentStillPlaying =
      speaking ||
      browserPlaybackActive ||
      pstnPacerActive ||
      Date.now() < agentSpeechPlaybackEndAt;
    // In local-preview speaker mode, strictly feed silence while agent speakers are playing or decaying so the agent never hears itself.
    // On PSTN, duck during playback when interruptions are disabled (or during the brief post-speech line echo tail).
    const shouldFeedSilence =
      agentStillPlaying &&
      (bridgeMode === 'local-preview' ||
        !config.interruptionsEnabled ||
        (!speaking && Date.now() < agentSpeechPlaybackEndAt));
    const frameToSend = shouldFeedSilence ? Buffer.alloc(pcm16k.length) : pcm16k;

    if (engineMode === 'gemini-live') {
      if (!geminiLiveSession && !geminiLiveConnecting && !reconnectTimer) {
        void openGeminiLiveSession();
      }
      if (geminiLiveReady && geminiLiveSession) {
        try {
          geminiLiveSession.sendRealtimeInput({
            audio: { data: frameToSend.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
          });
          lastAudioSentAt = Date.now();
        } catch {
          // ignore transient send error
        }
      } else {
        pendingPcm16k.push(frameToSend);
        if (pendingPcm16k.length > 60) pendingPcm16k.shift();
      }
      return;
    }

    if (!sttWs && !connecting && !reconnectTimer) {
      openSttSocket();
    }
    if (sttReady && sttWs && sttWs.readyState === WebSocket.OPEN) {
      try {
        sttWs.send(frameToSend);
        lastAudioSentAt = Date.now();
      } catch {
        // ignore transient send error
      }
    } else {
      pendingPcm16k.push(frameToSend);
      if (pendingPcm16k.length > 60) pendingPcm16k.shift();
    }
  };

  const bridge: LiveCallAgentBridge = {
    callSid,
    config,
    feedCallerMulaw: (mulawChunk: Buffer) => {
      if (closed || mulawChunk.length === 0) return;
      const pcm16k = upsampleMulaw8kToPcm16k(mulawChunk);
      sendPcm16kToStt(pcm16k);
    },
    feedCallerPcm16k: (pcm16k: Buffer) => {
      sendPcm16kToStt(pcm16k);
    },
    setBrowserPlaybackActive: (playing: boolean, tailMs = 0) => {
      if (closed) return;
      browserPlaybackActive = playing;
      if (playing) {
        geminiInputTextBuf = '';
        const guardMs = Math.max(400, Math.min(8000, tailMs || 1800));
        agentSpeechPlaybackEndAt = Math.max(agentSpeechPlaybackEndAt, Date.now() + guardMs);
      } else {
        geminiInputTextBuf = '';
        agentAudioCursorEnd = 0;
        const decayMs = Math.max(40, Math.min(350, tailMs || 80));
        agentSpeechPlaybackEndAt = Date.now() + decayMs;
      }
    },
    onStreamStarted: (openingDurationMs = 0) => {
      if (closed) return;
      if (openingDurationMs > 0) {
        agentSpeechPlaybackEndAt = Math.max(agentSpeechPlaybackEndAt, Date.now() + openingDurationMs + 350);
      }
      if (engineMode === 'gemini-live') {
        if (!geminiLiveSession && !geminiLiveConnecting) {
          void openGeminiLiveSession();
        }
      } else if (!sttWs && !connecting) {
        openSttSocket();
      }
    },
    speakGreeting: () => {
      if (closed || !config.greeting) return;
      if (engineMode === 'gemini-live' && geminiLiveReady && geminiLiveSession) {
        try {
          geminiLiveSession.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text: `The call just answered. Say your opening greeting warmly right now: "${config.greeting}"`,
                  },
                ],
              },
            ],
            turnComplete: true,
          });
          return;
        } catch {
          // fall through to standard TTS
        }
      }
      turnChain = turnChain
        .then(async () => {
          if (closed) return;
          await speakFullTextToCall(config.greeting);
        })
        .catch(() => {});
    },
    simulateCallerText: (text: string) => {
      const clean = text.trim();
      if (!clean || closed) return;
      if (engineMode === 'gemini-live') {
        history.push({ from: 'caller', text: clean });
        if (history.length > 16) history.splice(0, history.length - 16);
        notifyBrowser({
          type: 'agent_transcript',
          speaker: 'caller',
          text: clean,
          sttProvider: 'gemini-live',
        });
        if (geminiLiveSession && geminiLiveReady) {
          try {
            geminiLiveSession.sendClientContent({
              turns: [{ role: 'user', parts: [{ text: clean }] }],
              turnComplete: true,
            });
            return;
          } catch {
            // fall through to text pipeline
          }
        }
      }
      handleCallerTurn(clean);
    },
    injectDirective: (instruction: string) => {
      const clean = instruction.trim().slice(0, 400);
      if (!clean || closed) return;
      activeDirectives.push(clean);
      if (activeDirectives.length > 6) activeDirectives.shift();
      if (engineMode === 'gemini-live' && geminiLiveSession && geminiLiveReady) {
        try {
          geminiLiveSession.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text: `[Supervisor instruction — address this naturally with the caller right now: ${clean}]`,
                  },
                ],
              },
            ],
            turnComplete: true,
          });
          return;
        } catch {
          // fall through
        }
      }
      turnChain = turnChain
        .then(async () => {
          if (closed) return;
          const reply = await generateVoiceAgentReply({
            agent: getRuntimeAgentWithDirectives(),
            callerText: `[Supervisor instruction for you to address naturally with the caller right now: ${clean}]`,
            history,
          });
          if (closed || !reply) return;
          history.push({ from: 'agent', text: reply });
          if (history.length > 16) history.splice(0, history.length - 16);
          await speakFullTextToCall(reply);
        })
        .catch(() => {});
    },
    close: () => {
      closed = true;
      activeTurnAbort?.abort();
      activeTurnAbort = null;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (dgFlushTimer) {
        clearTimeout(dgFlushTimer);
        dgFlushTimer = null;
      }
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      if (geminiLiveSession) {
        try {
          geminiLiveSession.close();
        } catch {
          // ignore
        }
        geminiLiveSession = null;
        geminiLiveReady = false;
      }
      if (sttWs) {
        try {
          if (effectiveStt === 'assemblyai' && sttWs.readyState === WebSocket.OPEN) {
            sttWs.send(JSON.stringify({ type: 'Terminate' }));
          } else if (effectiveStt === 'deepgram' && sttWs.readyState === WebSocket.OPEN) {
            sttWs.send(JSON.stringify({ type: 'CloseStream' }));
          }
          sttWs.close();
        } catch {
          // ignore
        }
        sttWs = null;
      }
      geminiOutputPcm24kAccum = Buffer.alloc(0);
      pendingPcm16k = [];
    },
  };

  if (opts?.openImmediately) {
    openSttSocket();
  }
  return bridge;
}

function attachLiveCallAgentBridge(callSid: string, config: SanitizedAgentRuntimeConfig): LiveCallAgentBridge | null {
  if (!callSid) return null;
  closeLiveCallAgentBridge(callSid);
  const bridge = createLiveCallAgentBridge(callSid, config, {
    mode: 'pstn',
    openImmediately: false,
  });
  if (!bridge) return null;
  activeCallAgentBridges.set(callSid, bridge);
  return bridge;
}

function isTransientGeminiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /\b(503|429)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|temporarily/i.test(msg);
}

function formatFriendlyError(err: unknown, fallback: string): { status: number; message: string } {
  if (isTransientGeminiError(err)) {
    return {
      status: 503,
      message: 'Voice AI is temporarily busy. Please try again in a few seconds.',
    };
  }
  return {
    status: 500,
    message: err instanceof Error ? err.message : fallback,
  };
}

async function withGeminiRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientGeminiError(err) || attempt === retries) {
        throw err;
      }
      const delayMs = 450 * (attempt + 1) + Math.floor(Math.random() * 250);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

function computePcm16Rms(pcmBuf: Buffer): number {
  const sampleCount = Math.floor(pcmBuf.length / 2);
  if (sampleCount <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = pcmBuf.readInt16LE(i * 2) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / sampleCount);
}

const ASR_HALLUCINATION_EXACT = new Set([
  'thank you for watching',
  'thanks for watching',
  'subtitles by',
  'captions by',
  'amara org',
  'blank audio',
  'no speech',
  'background noise',
  'unintelligible',
  'inaudible',
]);

const LAUGH_TOKEN_PLACEHOLDER = '__RELAYTONE_LAUGH__';
const EXPLICIT_LAUGH_TAG_RE =
  /\[(?:laughter|laugh(?:s|ing)?|giggle(?:s|ing)?|chuckle(?:s|ing)?|snicker(?:s|ing)?)\]|\((?:laughter|laugh(?:s|ing)?|giggle(?:s|ing)?|chuckle(?:s|ing)?|snicker(?:s|ing)?)\)|<(?:laughter|laugh(?:s|ing)?|giggle(?:s|ing)?|chuckle(?:s|ing)?)>|\*(?:laughter|laugh(?:s|ing)?|giggle(?:s|ing)?|chuckle(?:s|ing)?)\*/gi;
const VERBAL_LAUGH_BURST_RE =
  /(?:^|[\s,!?])(?:ha(?:\s*[.,]?\s*ha)+|he(?:\s*[.,]?\s*he)+|haha+|hehe+)(?=$|[\s.,!?])/gi;
const SHORT_NOISE_HALLUCINATION_RE =
  /^(?:he'?s|he’s|hes|he|his|she'?s|she’s|shes|it'?s|it’s|its|uh+|um+|hm+|mm+|ah+|oh|huh|the|a|an)$/i;

function sanitizeTranscriptPhrase(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const withLaughMarker = raw.replace(EXPLICIT_LAUGH_TAG_RE, ` ${LAUGH_TOKEN_PLACEHOLDER} `);
  const stripped = withLaughMarker
    .replace(/\[[^\]]{1,40}\]/g, ' ')
    .replace(/\([^)]{1,40}\)/g, ' ')
    .replace(/<[^>]{1,40}>/g, ' ')
    .replace(/\*[^*]{1,30}\*/g, ' ')
    .replace(new RegExp(LAUGH_TOKEN_PLACEHOLDER, 'g'), '[laughter]')
    .replace(/(?:\[laughter\][\s,.!?]*){2,}/gi, '[laughter] ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return '';
  if (/^\[laughter\]$/i.test(stripped)) return '[laughter]';
  const normalized = stripped
    .replace(/\[laughter\]/gi, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) {
    return /\[laughter\]/i.test(stripped) ? '[laughter]' : '';
  }
  if (ASR_HALLUCINATION_EXACT.has(normalized)) return '';
  if (normalized.length <= 1 && !/^[ia0-9]$/i.test(normalized)) return '';
  return stripped;
}

function formatTtsTextForProvider(
  rawText: string,
  voiceProvider: string,
  variant?: 'sonic-3' | 'sonic-2' | 'gemini-flash' | 'gemini-lite',
): string {
  const cleaned = rawText.trim();
  if (!cleaned) return '';

  if (voiceProvider === 'cartesia') {
    if (variant === 'sonic-2') {
      return cleaned
        .replace(/\[laughter\]/gi, 'Haha!')
        .replace(/\s+/g, ' ')
        .trim();
    }
    // Cartesia Sonic-3 natively supports [laughter] inline; anchor standalone laughs so Sonic-3 never emits 0 bytes
    const formatted = cleaned
      .replace(EXPLICIT_LAUGH_TAG_RE, ' [laughter] ')
      .replace(VERBAL_LAUGH_BURST_RE, ' [laughter]')
      .replace(/(?:\[laughter\][\s,.!?]*){2,}/gi, '[laughter] ')
      .replace(/\s+/g, ' ')
      .trim();
    return /^\[laughter\]$/i.test(formatted) ? 'Haha, [laughter]' : formatted;
  }

  if (voiceProvider === 'gemini-voice-design') {
    if (variant === 'gemini-flash') {
      const formatted = cleaned
        .replace(/\[laughter\]/gi, '<laugh>')
        .replace(/\s+/g, ' ')
        .trim();
      return /^<laugh>$/i.test(formatted) ? 'Haha! <laugh>' : formatted;
    }
    return cleaned
      .replace(/\[laughter\]/gi, 'Haha!')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // ElevenLabs, Fish Audio, and self-hosted voices respond naturally to "Haha!" without speaking brackets
  return cleaned
    .replace(/\[laughter\]/gi, 'Haha!')
    .replace(/\s+/g, ' ')
    .trim();
}

interface DeepgramWordInfo {
  word?: string;
  punctuated_word?: string;
  confidence?: number;
}

interface DeepgramAlternativeInfo {
  transcript?: string;
  confidence?: number;
  words?: DeepgramWordInfo[];
}

function cleanDeepgramAlternative(alt: DeepgramAlternativeInfo | undefined): string {
  const rawTranscript = (alt?.transcript || '').trim();
  if (!rawTranscript) return '';

  const words = Array.isArray(alt?.words) ? alt.words : [];
  if (words.length > 0) {
    const tokens = words
      .map((w) => ({
        text: (w.punctuated_word || w.word || '').trim(),
        bare: (w.word || w.punctuated_word || '').replace(/[^\p{L}\p{N}'’]/gu, '').toLowerCase(),
        confidence: typeof w.confidence === 'number' ? w.confidence : alt?.confidence ?? 1,
      }))
      .filter((t) => t.text.length > 0);

    if (tokens.length > 0) {
      // Preserve genuine laugh/giggle syllables ("ha ha", "he he", "haha") without rewriting greetings like "hi hi"
      if (
        (tokens.length >= 2 &&
          tokens.every((t) => /^(?:ha+|he+|haha+|hehe+)$/i.test(t.bare))) ||
        (tokens.length === 1 && /^(?:haha+|hehe+)$/i.test(tokens[0].bare))
      ) {
        return '[laughter]';
      }

      // Drop only low-confidence isolated breath/chuckle noise while keeping real short words intact
      if (tokens.length <= 2 && tokens.every((t) => SHORT_NOISE_HALLUCINATION_RE.test(t.bare))) {
        const maxConf = Math.max(...tokens.map((t) => t.confidence));
        const hasPronounNoise = tokens.some((t) => /^(?:he'?s|he’s|hes|he|his|she'?s|she’s|shes|it'?s|it’s|its)$/i.test(t.bare));
        if (tokens.length === 1 && maxConf < (hasPronounNoise ? 0.55 : 0.52)) {
          return '';
        }
        if (tokens.length === 2 && hasPronounNoise && maxConf < 0.48) {
          return '';
        }
      }

      // Drop single ultra-low-confidence background clicks/breaths
      if (tokens.length === 1 && tokens[0].confidence < 0.42) {
        return '';
      }

      // Trim only ultra-low-confidence leading/trailing noise tokens so real words like "He's" or "The" stay intact
      while (
        tokens.length >= 2 &&
        SHORT_NOISE_HALLUCINATION_RE.test(tokens[0].bare) &&
        tokens[0].confidence < 0.35
      ) {
        tokens.shift();
      }
      while (
        tokens.length >= 2 &&
        SHORT_NOISE_HALLUCINATION_RE.test(tokens[tokens.length - 1].bare) &&
        tokens[tokens.length - 1].confidence < 0.35
      ) {
        tokens.pop();
      }

      const rebuilt = tokens.map((t) => t.text).join(' ').trim();
      return sanitizeTranscriptPhrase(rebuilt);
    }
  }

  const altConf = typeof alt?.confidence === 'number' ? alt.confidence : 1;
  const bareWords = rawTranscript
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'’\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (
    bareWords.length === 1 &&
    SHORT_NOISE_HALLUCINATION_RE.test(bareWords[0]) &&
    altConf < 0.55
  ) {
    return '';
  }
  if (bareWords.length <= 1 && altConf < 0.42) {
    return '';
  }
  return sanitizeTranscriptPhrase(rawTranscript);
}

const TRANSCRIPT_PHRASE_EQUIVALENTS: Array<[RegExp, string]> = [
  [/\b(?:i'm|i’m)\b/g, 'i am'],
  [/\b(?:you're|you’re)\b/g, 'you are'],
  [/\b(?:we're|we’re)\b/g, 'we are'],
  [/\b(?:they're|they’re)\b/g, 'they are'],
  [/\b(?:it's|it’s)\b/g, 'it is'],
  [/\b(?:that's|that’s)\b/g, 'that is'],
  [/\b(?:what's|what’s)\b/g, 'what is'],
  [/\b(?:there's|there’s)\b/g, 'there is'],
  [/\b(?:here's|here’s)\b/g, 'here is'],
  [/\b(?:who's|who’s)\b/g, 'who is'],
  [/\b(?:let's|let’s)\b/g, 'let us'],
  [/\b(?:i'll|i’ll)\b/g, 'i will'],
  [/\b(?:you'll|you’ll)\b/g, 'you will'],
  [/\b(?:we'll|we’ll)\b/g, 'we will'],
  [/\b(?:they'll|they’ll)\b/g, 'they will'],
  [/\b(?:he'll|he’ll)\b/g, 'he will'],
  [/\b(?:she'll|she’ll)\b/g, 'she will'],
  [/\b(?:it'll|it’ll)\b/g, 'it will'],
  [/\b(?:i've|i’ve)\b/g, 'i have'],
  [/\b(?:you've|you’ve)\b/g, 'you have'],
  [/\b(?:we've|we’ve)\b/g, 'we have'],
  [/\b(?:they've|they’ve)\b/g, 'they have'],
  [/\b(?:i'd|i’d)\b/g, 'i would'],
  [/\b(?:you'd|you’d)\b/g, 'you would'],
  [/\b(?:we'd|we’d)\b/g, 'we would'],
  [/\b(?:they'd|they’d)\b/g, 'they would'],
  [/\b(?:can't|can’t|cannot)\b/g, 'can not'],
  [/\b(?:won't|won’t)\b/g, 'will not'],
  [/\b(?:don't|don’t)\b/g, 'do not'],
  [/\b(?:didn't|didn’t)\b/g, 'did not'],
  [/\b(?:doesn't|doesn’t)\b/g, 'does not'],
  [/\b(?:isn't|isn’t)\b/g, 'is not'],
  [/\b(?:aren't|aren’t)\b/g, 'are not'],
  [/\b(?:wasn't|wasn’t)\b/g, 'was not'],
  [/\b(?:weren't|weren’t)\b/g, 'were not'],
  [/\b(?:haven't|haven’t)\b/g, 'have not'],
  [/\b(?:hasn't|hasn’t)\b/g, 'has not'],
  [/\b(?:couldn't|couldn’t)\b/g, 'could not'],
  [/\b(?:wouldn't|wouldn’t)\b/g, 'would not'],
  [/\b(?:shouldn't|shouldn’t)\b/g, 'should not'],
  [/\bgonna\b/g, 'going to'],
  [/\bwanna\b/g, 'want to'],
  [/\bgotta\b/g, 'got to'],
  [/\bok\b/g, 'okay'],
  [/\b(?:yeah|yep)\b/g, 'yes'],
  [/\bsec\b/g, 'second'],
  [/\bmin\b/g, 'minute'],
  [/\b0\b/g, 'zero'],
  [/\b1\b/g, 'one'],
  [/\b2\b/g, 'two'],
  [/\b3\b/g, 'three'],
  [/\b4\b/g, 'four'],
  [/\b5\b/g, 'five'],
  [/\b6\b/g, 'six'],
  [/\b7\b/g, 'seven'],
  [/\b8\b/g, 'eight'],
  [/\b9\b/g, 'nine'],
  [/\b10\b/g, 'ten'],
];

function normalizeTranscriptWords(text: string): string {
  if (!text) return '';
  let normalized = text.toLowerCase();
  for (const [pattern, replacement] of TRANSCRIPT_PHRASE_EQUIVALENTS) {
    normalized = normalized.replace(pattern, replacement);
  }
  return normalized
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripLeadingSpokenPrefix(chunk: string, alreadySpokenNorm: string): string {
  const trimmed = chunk.trim();
  const prefixNorm = alreadySpokenNorm.trim();
  if (!trimmed || !prefixNorm) return trimmed;

  const prefixWords = prefixNorm.split(' ').filter(Boolean);
  if (prefixWords.length === 0) return trimmed;

  const rawTokens = trimmed.split(/\s+/);
  const tokenWordPairs: Array<{ word: string; rawIndex: number }> = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tokenNorm = normalizeTranscriptWords(rawTokens[i]);
    if (!tokenNorm) continue;
    for (const w of tokenNorm.split(' ')) {
      if (w) tokenWordPairs.push({ word: w, rawIndex: i });
    }
  }

  const maxOffset = prefixWords.length >= 3 && tokenWordPairs.length > prefixWords.length ? 1 : 0;
  for (let offset = 0; offset <= maxOffset; offset++) {
    if (tokenWordPairs.length < offset + prefixWords.length) continue;
    let matched = true;
    for (let i = 0; i < prefixWords.length; i++) {
      if (tokenWordPairs[offset + i].word !== prefixWords[i]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      const lastMatchedRawIdx = tokenWordPairs[offset + prefixWords.length - 1].rawIndex;
      return rawTokens
        .slice(lastMatchedRawIdx + 1)
        .join(' ')
        .replace(/^[,.;:!?\-—]+\s*/, '')
        .trim();
    }
  }

  return trimmed;
}

function mergeTranscriptChunk(existing: string, incoming: string): string {
  const e = existing.trim();
  const i = incoming.trim();
  if (!e) return i;
  if (!i) return e;

  const eNorm = normalizeTranscriptWords(e);
  const iNorm = normalizeTranscriptWords(i);
  if (!iNorm) return e;
  if (!eNorm) return i;

  if (eNorm === iNorm) {
    return i.length >= e.length ? i : e;
  }
  if (iNorm.startsWith(`${eNorm} `)) {
    return i;
  }
  if (eNorm.endsWith(` ${iNorm}`)) {
    return e;
  }

  const eWords = eNorm.split(' ');
  const iWords = iNorm.split(' ');
  const maxOverlap = Math.min(eWords.length, iWords.length);
  for (let k = maxOverlap; k >= 1; k--) {
    let matches = true;
    for (let j = 0; j < k; j++) {
      if (eWords[eWords.length - k + j] !== iWords[j]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const remainder = stripLeadingSpokenPrefix(i, iWords.slice(0, k).join(' '));
      return remainder ? `${e} ${remainder}`.trim() : e;
    }
  }

  return `${e} ${i}`.trim();
}

async function transcribeWithDeepgramRest(safeMime: string, audioBase64: string): Promise<string> {
  const dgKey = getDeepgramApiKey();
  if (!dgKey) {
    throw new Error('DEEPGRAM_API_KEY is not configured.');
  }
  const audioBuf = Buffer.from(audioBase64, 'base64');
  const resp = await fetch(
    'https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&punctuate=true',
    {
      method: 'POST',
      headers: {
        Authorization: `Token ${dgKey}`,
        'Content-Type': safeMime || 'audio/wav',
      },
      body: new Uint8Array(audioBuf),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Deepgram STT failed (${resp.status}): ${errText}`);
  }
  const json = (await resp.json().catch(() => ({}))) as {
    results?: {
      channels?: Array<{
        alternatives?: Array<DeepgramAlternativeInfo>;
      }>;
    };
  };
  const alt = json.results?.channels?.[0]?.alternatives?.[0];
  return sanitizeTranscriptPhrase(cleanDeepgramAlternative(alt) || (alt?.transcript || '').trim());
}

async function transcribeAudioWithFallback(safeMime: string, audioBase64: string): Promise<string> {
  const dgKey = getDeepgramApiKey();
  if (dgKey && (Date.now() < geminiSttCooldownUntil || !process.env.GEMINI_API_KEY)) {
    return transcribeWithDeepgramRest(safeMime, audioBase64);
  }

  const prompt =
    'Transcribe ONLY clear, intentional human speech word-for-word with natural punctuation. If the speaker laughs, giggles, or chuckles, output [laughter]. Do NOT guess or invent words like "he\'s", "it\'s", or pronouns from breathing, sighs, static, clicks, speaker echo, or background noise—return an empty string if there is no speech or laughter.';
  let lastErr: unknown;

  try {
    const resp = await withGeminiRetry(
      () =>
        ttsAi.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: {
            parts: [{ inlineData: { mimeType: safeMime, data: audioBase64 } }, { text: prompt }],
          },
        }),
      0,
    );
    return sanitizeTranscriptPhrase((resp.text || '').trim().slice(0, 1500));
  } catch (err) {
    lastErr = err;
    if (isTransientGeminiError(err)) {
      geminiSttCooldownUntil = Date.now() + 90_000;
      if (dgKey) {
        return transcribeWithDeepgramRest(safeMime, audioBase64);
      }
    } else {
      console.warn('gemini-3.5-transcribe fallback:', err instanceof Error ? err.message : err);
    }
  }

  for (const modelName of ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const) {
    try {
      const resp = await withGeminiRetry(
        () =>
          ai.models.generateContent({
            model: modelName,
            contents: {
              parts: [{ inlineData: { mimeType: safeMime, data: audioBase64 } }, { text: prompt }],
            },
            ...(modelName === 'gemini-4-hydrogen'
              ? { config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } }
              : {}),
          }),
        0,
      );
      return sanitizeTranscriptPhrase((resp.text || '').trim().slice(0, 1500));
    } catch (err) {
      lastErr = err;
      if (isTransientGeminiError(err)) {
        geminiSttCooldownUntil = Date.now() + 90_000;
        if (dgKey) {
          return transcribeWithDeepgramRest(safeMime, audioBase64);
        }
      } else {
        throw err;
      }
    }
  }

  throw lastErr || new Error('Audio transcription failed.');
}

function ensurePlayableWavBuffer(buf: Buffer): Buffer {
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
    return buf;
  }
  const sampleRate = 24000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + buf.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(buf.length, 40);
  return Buffer.concat([header, buf]);
}

interface SpeechClipMeta {
  text: string;
  voiceProvider: string;
  voiceId?: string;
  stylePrompt?: string;
  baseVoiceName?: string;
}

const EPHEMERAL_CLIP_SIGNING_KEY = crypto.randomBytes(32).toString('hex');

function getClipSigningKey(): string {
  return (
    process.env.CLIP_SIGNING_SECRET ||
    process.env.SEED_VC_API_KEY ||
    process.env.SIGNALWIRE_API_TOKEN ||
    process.env.TWILIO_AUTH_TOKEN ||
    process.env.TELNYX_API_KEY ||
    process.env.GEMINI_API_KEY ||
    EPHEMERAL_CLIP_SIGNING_KEY
  );
}

function signTelnyxStreamSecret(): string {
  return crypto
    .createHmac('sha256', getClipSigningKey())
    .update('telnyx-media-stream')
    .digest('base64url')
    .slice(0, 24);
}

function verifyTelnyxStreamSecret(sig: string): boolean {
  if (!sig) return false;
  const expected = signTelnyxStreamSecret();
  if (sig.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

function isPstnCallId(callSid: string): boolean {
  return Boolean(callSid && callSid !== 'local' && !callSid.startsWith('sim_'));
}

function signClipMeta(meta: SpeechClipMeta): string {
  try {
    const key = getClipSigningKey();
    const candidates: SpeechClipMeta[] = [
      {
        text: meta.text.slice(0, 600),
        voiceProvider: meta.voiceProvider || 'gemini-voice-design',
        ...(meta.voiceId ? { voiceId: meta.voiceId } : {}),
        ...(meta.stylePrompt ? { stylePrompt: meta.stylePrompt.slice(0, 260) } : {}),
        ...(meta.baseVoiceName ? { baseVoiceName: meta.baseVoiceName } : {}),
      },
      {
        text: meta.text.slice(0, 450),
        voiceProvider: meta.voiceProvider || 'gemini-voice-design',
        ...(meta.voiceId ? { voiceId: meta.voiceId } : {}),
        ...(meta.baseVoiceName ? { baseVoiceName: meta.baseVoiceName } : {}),
      },
      {
        text: meta.text.slice(0, 220),
        voiceProvider: meta.voiceProvider || 'gemini-voice-design',
        ...(meta.baseVoiceName ? { baseVoiceName: meta.baseVoiceName } : {}),
      },
    ];
    for (const candidate of candidates) {
      const payloadB64 = Buffer.from(JSON.stringify(candidate), 'utf8').toString('base64url');
      if (payloadB64.length <= 1200) {
        const sig = crypto
          .createHmac('sha256', key)
          .update(payloadB64)
          .digest('base64url')
          .slice(0, 16);
        return `${payloadB64}.${sig}`;
      }
    }
    return '';
  } catch {
    return '';
  }
}

function verifySignedClipMeta(token: string): SpeechClipMeta | null {
  try {
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const payloadB64 = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = crypto
      .createHmac('sha256', getClipSigningKey())
      .update(payloadB64)
      .digest('base64url')
      .slice(0, 16);
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as SpeechClipMeta;
    if (!parsed?.text || typeof parsed.text !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildAudioUrl(
  baseUrl: string,
  clipId: string,
  mimeType: string,
  metaToken?: string,
  forTelephony = true,
): string {
  const ext = mimeType === 'audio/mpeg' ? '.mp3' : '.wav';
  const params = new URLSearchParams();
  if (forTelephony) params.set('tel', '1');
  if (metaToken) params.set('t', metaToken);
  const qs = params.toString();
  return `${baseUrl}/api/audio/${clipId}${ext}${qs ? `?${qs}` : ''}`;
}

interface TwilioLiveStream {
  callSid: string;
  streamSid: string;
  ws: WebSocket;
  pacer: TwilioStreamPacer;
  openingClipId?: string;
  bidirectional: boolean;
}

interface BrowserLiveSession {
  callSid: string;
  baseUrl: string;
  ws: WebSocket;
  engine: 'streaming-stt-tts' | 'speech-to-speech' | 'rvc-stream' | 'agent-autonomous' | 'direct-passthrough';
  voiceProvider: string;
  voiceId: string;
  stylePrompt: string;
  baseVoiceName: string;
  mode: 'pstn' | 'local-preview';
  monitorSelf: boolean;
  echoGuardEnabled: boolean;
  userMicSpeaking: boolean;
  lastMicAudioAt: number;
  outboundEchoGuardUntil: number;
  callerGuardStats?: { ducked: number; total: number; lastLogAt: number };
  ttsInFlightCount: number;
  s2sQueue?: Promise<void>;
  s2sNoiseIsolation: boolean;
  s2sGeneration: number;
  s2sPlaybackEndAt: number;
  s2sRecentHashes: Array<{ hash: string; at: number }>;
  s2sSeenUtteranceIds: Set<string>;
  geminiSession: Awaited<ReturnType<typeof liveAi.live.connect>> | null;
  connectingGeneration: number | null;
  sttGeneration: number;
  pendingPcmQueue: string[];
  pendingRawPcmChunks: Buffer[];
  pendingRawPcmBytes: number;
  pendingTextBuffer: string;
  latestInterimText: string;
  turnSpokenNorm: string;
  turnSpokenLocked: boolean;
  turnAudioSent: boolean;
  seenTurnCompleteSinceAudio: boolean;
  pendingTurnReset: boolean;
  turnEndedAt: number;
  fallbackTranscribing?: boolean;
  geminiSttFailed?: boolean;
  geminiSttConsecutiveFailures: number;
  dgWs: WebSocket | null;
  dgConnecting: boolean;
  dgReady: boolean;
  dgDisabled: boolean;
  dgTier: 'flux' | 'nova-3' | 'nova-2';
  dgModelIndex: number;
  dgFluxTurnActive: boolean;
  dgFluxTurnIndex: number | null;
  dgSpokenTurnIndices: Set<number>;
  dgEagerWarmSent: boolean;
  dgReconnectAttempts: number;
  dgReconnectTimer: ReturnType<typeof setTimeout> | null;
  dgFatalError: boolean;
  dgTurnConsumedNorm: string;
  dgTurnLastTranscript: string;
  dgPendingPcmQueue: Buffer[];
  dgFinalBuffer: string;
  dgFinalizePending: boolean;
  dgAudioSinceFlush: boolean;
  dgLastAudioSentAt: number;
  dgWaitSpokenWords: string[];
  dgWaitSpokenAt: number;
  lastDeepgramSpokenNorm: string;
  lastDeepgramSpokenAt: number;
  recentSpokenUtterances: Array<{
    norm: string;
    words: string[];
    spokenAt: number;
    playbackEndAt: number;
  }>;
  dgKeepAliveTimer: ReturnType<typeof setInterval> | null;
  dgFlushTimer: ReturnType<typeof setTimeout> | null;
  dgFinalWaitTimer: ReturnType<typeof setTimeout> | null;
  dgKeyterms: string[];
  dgLanguage: string;
  dgPttMode: boolean;
  sttProvider: 'deepgram' | 'assemblyai';
  aaiWs: WebSocket | null;
  aaiConnecting: boolean;
  aaiReady: boolean;
  aaiDisabled: boolean;
  aaiFatalError: boolean;
  aaiModelIndex: number;
  aaiActiveModel: string;
  aaiReconnectAttempts: number;
  aaiReconnectTimer: ReturnType<typeof setTimeout> | null;
  aaiKeepAliveTimer: ReturnType<typeof setInterval> | null;
  aaiSpokenTurnOrders: Set<number>;
  aaiTurnActive: boolean;
  cartesiaBridge: CartesiaLiveBridge | null;
  elevenLabsBridge: ElevenLabsLiveBridge | null;
  deepgramAuraBridge: DeepgramAuraLiveBridge | null;
  rvcWs: WebSocket | null;
  rvcConnecting: boolean;
  rvcReady: boolean;
  rvcWorkerReady: boolean;
  rvcConversionFailed: boolean;
  rvcWatchdogTimer: ReturnType<typeof setTimeout> | null;
  rvcInitWatchdogTimer: ReturnType<typeof setTimeout> | null;
  rvcReconnectAttempts: number;
  rvcReconnectTimer: ReturnType<typeof setTimeout> | null;
  rvcPitchShift: number;
  rvcF0Condition: boolean;
  rvcPendingChunks: Buffer[];
  rvcActiveBurst: boolean;
  rvcBurstTimer: ReturnType<typeof setTimeout> | null;
  rvcReferenceAudioUrl?: string;
  workspaceId?: string;
  ownerUserId?: string;
  agentConfig: SanitizedAgentRuntimeConfig | null;
  agentHistory: Array<{ from: 'agent' | 'caller'; text: string }>;
  localAgentBridge: LiveCallAgentBridge | null;
  ttsChain: Promise<void>;
  synthesisEpoch: number;
  activeTtsAbort: AbortController | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  finalWaitTimer: ReturnType<typeof setTimeout> | null;
  turnResetTimer: ReturnType<typeof setTimeout> | null;
  sentNotice: boolean;
  closed: boolean;
}

const twilioLiveStreams = new Map<string, TwilioLiveStream>();
const browserLiveSessions = new Map<string, BrowserLiveSession>();

function markOutboundEchoGuard(callSid: string, tailMs = 220): void {
  if (!callSid) return;
  const session = browserLiveSessions.get(callSid);
  if (!session || session.closed || session.mode !== 'pstn') return;
  const twilioStream = twilioLiveStreams.get(callSid);
  const pacerGuardMs = twilioStream ? twilioStream.pacer.getEchoGuardRemainingMs(tailMs) : tailMs;
  const targetUntil = Date.now() + Math.max(tailMs, pacerGuardMs);
  if (targetUntil > session.outboundEchoGuardUntil) {
    session.outboundEchoGuardUntil = targetUntil;
  }
}

function shouldSuppressCallerReturn(callSid: string, rawMulaw?: Buffer): boolean {
  if (!callSid) return false;
  const session = browserLiveSessions.get(callSid);
  if (!session || session.closed || session.mode !== 'pstn' || !session.echoGuardEnabled) {
    return false;
  }
  const twilioStream = twilioLiveStreams.get(callSid);
  const now = Date.now();
  const activePlayback =
    Boolean(twilioStream?.pacer.isTransmitting()) ||
    Boolean(twilioStream?.pacer.isSendingOrWithinTail(180)) ||
    now < session.outboundEchoGuardUntil;
  if (!activePlayback) {
    return false;
  }
  // Never hard-drop audible caller speech during full-duplex talkover; only suppress quiet/faint return bleed
  if (rawMulaw && !isMulawBufferSilent(rawMulaw, 420)) {
    return false;
  }
  return true;
}

// How quiet caller audio is handled while your cloned voice is playing (PSTN echo guard).
//   duck   (default): quiet frames are attenuated, never deleted, so soft words survive.
//   legacy: previous behaviour, quiet frames are dropped (instant rollback switch).
//   off:    caller audio is never touched.
type CallerReturnGuardMode = 'duck' | 'legacy' | 'off';
const CALLER_RETURN_GUARD_MODE: CallerReturnGuardMode = (() => {
  const v = (process.env.CALLER_RETURN_GUARD_MODE || 'duck').trim().toLowerCase();
  return v === 'legacy' || v === 'off' ? v : 'duck';
})();
const CALLER_RETURN_DUCK_DB = (() => {
  const n = parseFloat(process.env.CALLER_RETURN_DUCK_DB ?? '');
  return Number.isFinite(n) ? Math.max(-30, Math.min(0, n)) : -9;
})();
const CALLER_RETURN_DUCK_GAIN = Math.pow(10, CALLER_RETURN_DUCK_DB / 20);

function applyCallerReturnGuard(callSid: string, rawMulaw: Buffer): Buffer | null {
  if (CALLER_RETURN_GUARD_MODE === 'off') return rawMulaw;
  const quietBleed = shouldSuppressCallerReturn(callSid, rawMulaw);
  if (CALLER_RETURN_GUARD_MODE === 'legacy') {
    return quietBleed ? null : rawMulaw;
  }
  const session = browserLiveSessions.get(callSid);
  if (session) {
    const stats = session.callerGuardStats || (session.callerGuardStats = { ducked: 0, total: 0, lastLogAt: Date.now() });
    stats.total += 1;
    if (quietBleed) stats.ducked += 1;
    const nowMs = Date.now();
    if (nowMs - stats.lastLogAt >= 10_000) {
      if (stats.ducked > 0) {
        console.log(
          `[caller-return-guard] call=...${callSid.slice(-6)} mode=duck ducked=${stats.ducked}/${stats.total} chunks gain=${CALLER_RETURN_DUCK_DB}dB`,
        );
      }
      stats.ducked = 0;
      stats.total = 0;
      stats.lastLogAt = nowMs;
    }
  }
  return quietBleed ? attenuateMulaw(rawMulaw, CALLER_RETURN_DUCK_GAIN) : rawMulaw;
}

function isLikelyEchoOrDuplicateSpeech(
  candidateNorm: string,
  recent: BrowserLiveSession['recentSpokenUtterances'],
  now: number,
  ttsInFlight: boolean,
): boolean {
  // Prune stale entries well past playback tail
  while (recent.length > 0 && now > recent[0].playbackEndAt + 4500 && now - recent[0].spokenAt > 6000) {
    recent.shift();
  }
  if (!candidateNorm || recent.length === 0) return false;
  const candWords = candidateNorm.split(' ').filter(Boolean);
  if (candWords.length === 0) return false;

  for (let i = recent.length - 1; i >= 0; i--) {
    const entry = recent[i];
    const inActivePlaybackEchoWindow = ttsInFlight || now <= entry.playbackEndAt + 750;
    const inRecentCommitWindow = now <= entry.playbackEndAt + 1200 && now - entry.spokenAt <= 2000;
    if (!inActivePlaybackEchoWindow && !inRecentCommitWindow) continue;

    if (candidateNorm === entry.norm) {
      if (inActivePlaybackEchoWindow || candWords.length >= 2) {
        return true;
      }
      continue;
    }

    if (inActivePlaybackEchoWindow) {
      if (
        candWords.length >= 2 &&
        (entry.norm.includes(candidateNorm) || candidateNorm.includes(entry.norm))
      ) {
        return true;
      }
      if (
        candWords.length === 1 &&
        candWords[0].length >= 3 &&
        entry.words.length <= 3 &&
        entry.words.includes(candWords[0])
      ) {
        return true;
      }
    }

    if (candWords.length >= 2 && entry.words.length >= 2) {
      const entryCounts = new Map<string, number>();
      for (const w of entry.words) {
        entryCounts.set(w, (entryCounts.get(w) || 0) + 1);
      }
      let overlap = 0;
      for (const w of candWords) {
        const rem = entryCounts.get(w) || 0;
        if (rem > 0) {
          overlap += 1;
          entryCounts.set(w, rem - 1);
        }
      }
      const candRatio = overlap / candWords.length;
      const minRatio = overlap / Math.min(candWords.length, entry.words.length);
      if (inActivePlaybackEchoWindow && (candRatio >= 0.7 || (overlap >= 3 && minRatio >= 0.72))) {
        return true;
      }
      if (
        inRecentCommitWindow &&
        candWords.length >= 3 &&
        overlap / Math.max(candWords.length, entry.words.length) >= 0.8
      ) {
        return true;
      }
    }
  }
  return false;
}

function consumeSpokenPrefixWords(rawText: string, spokenWords: string[]): string {
  const trimmed = rawText.trim();
  if (!trimmed || spokenWords.length === 0) return trimmed;
  const rawTokens = trimmed.split(/\s+/);
  const tokenWordPairs: Array<{ word: string; rawIndex: number }> = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tokenNorm = normalizeTranscriptWords(rawTokens[i]);
    if (!tokenNorm) continue;
    for (const w of tokenNorm.split(' ')) {
      if (w) tokenWordPairs.push({ word: w, rawIndex: i });
    }
  }
  if (tokenWordPairs.length === 0) return '';

  // Try matching incoming words as a prefix/continuation anywhere inside spokenWords (handles split Finalize chunks)
  let matchedCount = 0;
  for (let start = 0; start < spokenWords.length; start++) {
    let k = 0;
    while (
      k < tokenWordPairs.length &&
      start + k < spokenWords.length &&
      tokenWordPairs[k].word === spokenWords[start + k]
    ) {
      k++;
    }
    if (k === tokenWordPairs.length || (start === 0 && k >= Math.min(2, spokenWords.length))) {
      if (k > matchedCount) {
        matchedCount = k;
        if (k === tokenWordPairs.length) {
          // Consume matched words up through start+k so trailing split chunks still get matched
          spokenWords.splice(0, start + k);
          return '';
        }
      }
    }
  }
  if (matchedCount > 0) {
    const nextRawIdx = tokenWordPairs[matchedCount - 1].rawIndex + 1;
    spokenWords.splice(0, spokenWords.length);
    return rawTokens
      .slice(nextRawIdx)
      .join(' ')
      .replace(/^[,.;:!?\-—]+\s*/, '')
      .trim();
  }
  return trimmed;
}

function emitMulawChunkToTargets(params: {
  callSid: string;
  mulawChunk: Buffer;
  browserWs?: WebSocket | null;
  sendPreviewToBrowser: boolean;
}): boolean {
  const { callSid, mulawChunk, browserWs, sendPreviewToBrowser } = params;
  if (mulawChunk.length === 0) return false;

  let sentToTwilio = false;
  const twilioStream = callSid ? twilioLiveStreams.get(callSid) : undefined;
  if (
    twilioStream &&
    twilioStream.bidirectional &&
    twilioStream.streamSid &&
    twilioStream.ws.readyState === twilioStream.ws.OPEN
  ) {
    twilioStream.pacer.enqueue(mulawChunk);
    sentToTwilio = true;
    markOutboundEchoGuard(callSid, 220);
  }

  const targetBrowserWs =
    browserWs || (callSid ? browserLiveSessions.get(callSid)?.ws : undefined);
  if (
    sendPreviewToBrowser &&
    targetBrowserWs &&
    targetBrowserWs.readyState === targetBrowserWs.OPEN
  ) {
    targetBrowserWs.send(
      JSON.stringify({
        type: 'preview_audio',
        mulawBase64: mulawChunk.toString('base64'),
      }),
    );
  }
  return sentToTwilio;
}

function flushTwilioStreamTail(callSid: string): void {
  const twilioStream = callSid ? twilioLiveStreams.get(callSid) : undefined;
  if (twilioStream?.bidirectional) {
    twilioStream.pacer.flushTail();
    markOutboundEchoGuard(callSid, 220);
  }
}

interface CartesiaContextEntry {
  voiceId: string;
  onChunk: (mulawChunk: Buffer) => void;
  onEndTurn?: () => void;
  bytesSent: number;
  waiter: {
    continueTurn: boolean;
    settled: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    resolve: (res: { ok: boolean; bytesSent: number }) => void;
  } | null;
}

interface CartesiaLiveBridge {
  warmUp: () => void;
  sendClause: (params: {
    text: string;
    voiceId: string;
    continueTurn: boolean;
    signal?: AbortSignal;
    onChunk: (mulawChunk: Buffer) => void;
    onEndTurn?: () => void;
  }) => Promise<{ ok: boolean; bytesSent: number }>;
  finishActiveContext: () => void;
  cancelActiveContext: () => void;
  close: () => void;
}

function createCartesiaLiveBridge(): CartesiaLiveBridge {
  let ws: WebSocket | null = null;
  let connectPromise: Promise<WebSocket | null> | null = null;
  let activeContextId: string | null = null;
  let lastVoiceId = '';
  let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;
  let modelId: 'sonic-3' | 'sonic-2' = 'sonic-3';
  let apiVersion: '2025-04-16' | '2024-11-13' = '2025-04-16';
  let closed = false;
  const contexts = new Map<string, CartesiaContextEntry>();

  const clearIdleCloseTimer = () => {
    if (idleCloseTimer) {
      clearTimeout(idleCloseTimer);
      idleCloseTimer = null;
    }
  };

  const settleWaiter = (entry: CartesiaContextEntry, ok: boolean) => {
    const waiter = entry.waiter;
    if (!waiter || waiter.settled) return;
    waiter.settled = true;
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    entry.waiter = null;
    waiter.resolve({ ok, bytesSent: entry.bytesSent });
  };

  const settleAllPending = (ok: boolean) => {
    for (const [ctxId, entry] of contexts.entries()) {
      settleWaiter(entry, ok && entry.bytesSent > 0);
      if (!ok) contexts.delete(ctxId);
    }
  };

  const ensureConnected = (): Promise<WebSocket | null> => {
    if (closed) return Promise.resolve(null);
    const rawKey = process.env.CARTESIA_API_KEY;
    if (!rawKey) return Promise.resolve(null);
    if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(ws);
    if (connectPromise) return connectPromise;

    const cartesiaKey = stripWrappingQuotes(rawKey);
    const wsUrl = `wss://api.cartesia.ai/tts/websocket?api_key=${encodeURIComponent(cartesiaKey)}&cartesia_version=${apiVersion}`;
    connectPromise = new Promise<WebSocket | null>((resolve) => {
      let opened = false;
      const socket = new WebSocket(wsUrl);
      const handshakeTimer = setTimeout(() => {
        if (!opened) {
          try {
            socket.terminate();
          } catch {
            // ignore
          }
          connectPromise = null;
          resolve(null);
        }
      }, 4000);

      socket.on('open', () => {
        opened = true;
        clearTimeout(handshakeTimer);
        connectPromise = null;
        if (closed) {
          try {
            socket.close();
          } catch {
            // ignore
          }
          resolve(null);
          return;
        }
        ws = socket;
        resolve(socket);
      });

      socket.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            type?: string;
            data?: string;
            done?: boolean;
            error?: string;
            message?: string;
            context_id?: string;
          };
          if (msg.type === 'error') {
            console.warn('Cartesia WS error frame:', msg.message || msg.error || 'unknown error');
          }
          const ctxId = msg.context_id || activeContextId || '';
          const entry = ctxId ? contexts.get(ctxId) : undefined;
          if (!entry) {
            if (msg.type === 'error') {
              const errLower = `${msg.message || ''} ${msg.error || ''}`.toLowerCase();
              if (modelId === 'sonic-3' && /model|sonic-3|unsupported|not found/.test(errLower)) {
                modelId = 'sonic-2';
                apiVersion = '2024-11-13';
              }
              try {
                socket.close();
              } catch {
                // ignore
              }
              settleAllPending(false);
            }
            return;
          }

          if (msg.data) {
            const chunk = Buffer.from(msg.data, 'base64');
            if (chunk.length > 0) {
              entry.bytesSent += chunk.length;
              entry.onChunk(chunk);
              // When streaming clauses continuously (continue: true), resolve as soon as audio starts
              // flowing so the next spoken clause can append seamlessly to the same context_id.
              if (entry.waiter?.continueTurn) {
                settleWaiter(entry, true);
              }
            }
          }

          if (msg.done || msg.type === 'done') {
            settleWaiter(entry, entry.bytesSent > 0);
            entry.onEndTurn?.();
            contexts.delete(ctxId);
            if (activeContextId === ctxId) {
              activeContextId = null;
              clearIdleCloseTimer();
            }
          } else if (msg.type === 'error') {
            const hadAudio = entry.bytesSent > 0;
            const errLower = `${msg.message || ''} ${msg.error || ''}`.toLowerCase();
            if (
              !hadAudio &&
              modelId === 'sonic-3' &&
              /model|sonic-3|unsupported|not found/.test(errLower)
            ) {
              modelId = 'sonic-2';
              apiVersion = '2024-11-13';
              if (ws === socket) {
                ws = null;
              }
              try {
                socket.close();
              } catch {
                // ignore
              }
            }
            settleWaiter(entry, false);
            contexts.delete(ctxId);
            if (activeContextId === ctxId) {
              activeContextId = null;
              clearIdleCloseTimer();
            }
          }
        } catch {
          // ignore malformed Cartesia WS JSON
        }
      });

      socket.on('error', () => {
        if (!opened) {
          clearTimeout(handshakeTimer);
          connectPromise = null;
          resolve(null);
        }
      });

      socket.on('close', () => {
        clearTimeout(handshakeTimer);
        connectPromise = null;
        if (ws === socket) {
          ws = null;
        }
        activeContextId = null;
        clearIdleCloseTimer();
        settleAllPending(false);
      });
    });

    return connectPromise;
  };

  const finishActiveContext = () => {
    clearIdleCloseTimer();
    const ctxId = activeContextId;
    if (!ctxId) return;
    const entry = contexts.get(ctxId);
    const voiceIdToSend = entry?.voiceId || lastVoiceId;
    activeContextId = null;
    if (ws && ws.readyState === WebSocket.OPEN && voiceIdToSend) {
      try {
        ws.send(
          JSON.stringify({
            model_id: modelId,
            transcript: '',
            voice: { mode: 'id', id: voiceIdToSend },
            language: 'en',
            context_id: ctxId,
            output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
            continue: false,
          }),
        );
      } catch {
        // ignore
      }
      if (entry) {
        // Wait for Cartesia 'done' frame naturally; only force-cleanup after 6s if socket stalls
        setTimeout(() => {
          if (contexts.has(ctxId)) {
            settleWaiter(entry, entry.bytesSent > 0);
            entry.onEndTurn?.();
            contexts.delete(ctxId);
          }
        }, 6000);
      }
    } else if (entry) {
      settleWaiter(entry, entry.bytesSent > 0);
      entry.onEndTurn?.();
      contexts.delete(ctxId);
    }
  };

  const cancelActiveContext = () => {
    clearIdleCloseTimer();
    const ctxId = activeContextId;
    activeContextId = null;
    if (ctxId) {
      const entry = contexts.get(ctxId);
      if (entry) {
        settleWaiter(entry, false);
        contexts.delete(ctxId);
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ context_id: ctxId, cancel: true }));
        } catch {
          // ignore
        }
      }
    }
    settleAllPending(false);
  };

  return {
    warmUp: () => {
      void ensureConnected();
    },
    sendClause: async ({ text, voiceId, continueTurn, signal, onChunk, onEndTurn }) => {
      if (closed || signal?.aborted) return { ok: false, bytesSent: 0 };
      const socket = await ensureConnected();
      if (!socket || socket.readyState !== WebSocket.OPEN || signal?.aborted) {
        return { ok: false, bytesSent: 0 };
      }

      clearIdleCloseTimer();
      lastVoiceId = voiceId;
      const isContinuation = Boolean(activeContextId && contexts.has(activeContextId));
      const contextId =
        isContinuation && activeContextId
          ? activeContextId
          : crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      if (continueTurn) {
        activeContextId = contextId;
        idleCloseTimer = setTimeout(() => {
          finishActiveContext();
        }, 2400);
      } else {
        activeContextId = null;
      }

      const existing = contexts.get(contextId);
      const entry: CartesiaContextEntry = existing || {
        voiceId,
        onChunk,
        onEndTurn,
        bytesSent: 0,
        waiter: null,
      };
      entry.voiceId = voiceId;
      entry.onChunk = onChunk;
      entry.onEndTurn = onEndTurn;
      const clauseStartBytes = entry.bytesSent;
      contexts.set(contextId, entry);

      return new Promise<{ ok: boolean; bytesSent: number }>((resolve) => {
        const onAbort = () => {
          cancelActiveContext();
          resolve({ ok: false, bytesSent: entry.bytesSent - clauseStartBytes });
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(
          () => {
            if (entry.waiter && !entry.waiter.settled) {
              const produced = entry.bytesSent > clauseStartBytes;
              settleWaiter(entry, produced);
              if (!continueTurn || !produced) {
                if (produced) entry.onEndTurn?.();
                contexts.delete(contextId);
                if (activeContextId === contextId) activeContextId = null;
              }
            }
          },
          continueTurn ? 2400 : 12_000,
        );

        entry.waiter = {
          continueTurn,
          settled: false,
          timer,
          resolve: (res) => {
            signal?.removeEventListener('abort', onAbort);
            resolve({ ok: res.ok, bytesSent: Math.max(0, entry.bytesSent - clauseStartBytes) });
          },
        };

        try {
          // Cartesia requires model_id, voice, language, and output_format on every chunk in a continued context
          const payload = {
            model_id: modelId,
            transcript: continueTurn ? `${text.trim()} ` : text.trim(),
            voice: { mode: 'id', id: voiceId },
            language: 'en',
            context_id: contextId,
            output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
            continue: continueTurn,
          };
          socket.send(JSON.stringify(payload));
        } catch {
          signal?.removeEventListener('abort', onAbort);
          settleWaiter(entry, false);
          contexts.delete(contextId);
        }
      });
    },
    finishActiveContext,
    cancelActiveContext,
    close: () => {
      closed = true;
      cancelActiveContext();
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        ws = null;
      }
    },
  };
}

interface ElevenLabsLiveBridge {
  warmUp: (voiceId: string) => void;
  sendClause: (params: {
    text: string;
    voiceId: string;
    continueTurn?: boolean;
    signal?: AbortSignal;
    onChunk: (mulawChunk: Buffer) => void;
    onEndTurn?: () => void;
  }) => Promise<{ ok: boolean; bytesSent: number }>;
  cancelActive: () => void;
  close: () => void;
}

function createElevenLabsLiveBridge(): ElevenLabsLiveBridge {
  let ws: WebSocket | null = null;
  let activeVoiceId = '';
  let connectPromise: Promise<WebSocket | null> | null = null;
  let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  let activeTurn: {
    onChunk: (mulawChunk: Buffer) => void;
    onEndTurn?: () => void;
    bytesSent: number;
    settled: boolean;
    safetyTimer: ReturnType<typeof setTimeout> | null;
    drainTimer: ReturnType<typeof setTimeout> | null;
    resolve: (res: { ok: boolean; bytesSent: number }) => void;
  } | null = null;

  const clearTimers = () => {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  };

  const settleTurn = (ok: boolean, triggerEnd = false) => {
    const turn = activeTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    if (turn.safetyTimer) clearTimeout(turn.safetyTimer);
    if (turn.drainTimer) clearTimeout(turn.drainTimer);
    turn.safetyTimer = null;
    turn.drainTimer = null;
    activeTurn = null;
    if (triggerEnd) turn.onEndTurn?.();
    turn.resolve({ ok, bytesSent: turn.bytesSent });
  };

  const closeSocketOnly = () => {
    clearTimers();
    connectPromise = null;
    if (ws) {
      const s = ws;
      ws = null;
      try {
        if (s.readyState === WebSocket.OPEN) {
          s.send(JSON.stringify({ text: '' }));
        }
        s.close();
      } catch {
        // ignore
      }
    }
  };

  const ensureConnected = (voiceId: string): Promise<WebSocket | null> => {
    if (closed || !voiceId) return Promise.resolve(null);
    const rawKey = process.env.ELEVENLABS_API_KEY;
    if (!rawKey) return Promise.resolve(null);
    if (ws && ws.readyState === WebSocket.OPEN && activeVoiceId === voiceId) {
      return Promise.resolve(ws);
    }
    if (activeVoiceId && activeVoiceId !== voiceId) {
      settleTurn(false, false);
      closeSocketOnly();
    }
    if (connectPromise && activeVoiceId === voiceId) return connectPromise;

    const elevenKey = stripWrappingQuotes(rawKey);
    activeVoiceId = voiceId;
    const wsUrl = `wss://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream-input?model_id=eleven_flash_v2_5&output_format=ulaw_8000&inactivity_timeout=180`;

    connectPromise = new Promise<WebSocket | null>((resolve) => {
      let opened = false;
      const socket = new WebSocket(wsUrl, {
        headers: { 'xi-api-key': elevenKey },
      });
      const handshakeTimer = setTimeout(() => {
        if (!opened) {
          try {
            socket.terminate();
          } catch {
            // ignore
          }
          if (ws === socket) ws = null;
          connectPromise = null;
          resolve(null);
        }
      }, 4000);

      socket.on('open', () => {
        opened = true;
        clearTimeout(handshakeTimer);
        connectPromise = null;
        if (closed || activeVoiceId !== voiceId) {
          try {
            socket.close();
          } catch {
            // ignore
          }
          resolve(null);
          return;
        }
        ws = socket;
        try {
          socket.send(
            JSON.stringify({
              text: ' ',
              voice_settings: { stability: 0.45, similarity_boost: 0.75, style: 0 },
              generation_config: { chunk_length_schedule: [45, 80, 120, 180] },
            }),
          );
        } catch {
          // ignore
        }
        clearTimers();
        keepAliveTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN && !activeTurn) {
            try {
              socket.send(JSON.stringify({ text: ' ' }));
            } catch {
              // ignore
            }
          }
        }, 15_000);
        resolve(socket);
      });

      socket.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            audio?: string | null;
            isFinal?: boolean;
            error?: string;
          };
          const turn = activeTurn;
          if (!turn || turn.settled) return;
          if (typeof msg.audio === 'string' && msg.audio.length > 0) {
            const chunk = Buffer.from(msg.audio, 'base64');
            if (chunk.length > 0) {
              turn.bytesSent += chunk.length;
              turn.onChunk(chunk);
              if (turn.drainTimer) clearTimeout(turn.drainTimer);
              turn.drainTimer = setTimeout(() => {
                settleTurn(turn.bytesSent > 0, true);
              }, 210);
            }
          }
          if (msg.isFinal) {
            settleTurn(turn.bytesSent > 0, true);
          } else if (msg.error) {
            settleTurn(false, false);
            closeSocketOnly();
          }
        } catch {
          // ignore malformed ElevenLabs frame
        }
      });

      socket.on('error', () => {
        if (!opened) {
          clearTimeout(handshakeTimer);
          connectPromise = null;
          resolve(null);
        }
      });

      socket.on('close', () => {
        clearTimeout(handshakeTimer);
        if (ws === socket) {
          clearTimers();
          ws = null;
          connectPromise = null;
        }
        settleTurn(Boolean(activeTurn && activeTurn.bytesSent > 0), true);
      });
    });

    return connectPromise;
  };

  return {
    warmUp: (voiceId: string) => {
      if (voiceId && !voiceId.startsWith('gemini-')) {
        void ensureConnected(voiceId);
      }
    },
    sendClause: async ({ text, voiceId, signal, onChunk, onEndTurn }) => {
      if (closed || signal?.aborted || !voiceId) return { ok: false, bytesSent: 0 };
      const socket = await ensureConnected(voiceId);
      if (!socket || socket.readyState !== WebSocket.OPEN || signal?.aborted) {
        return { ok: false, bytesSent: 0 };
      }
      if (activeTurn) {
        settleTurn(activeTurn.bytesSent > 0, false);
      }
      return new Promise<{ ok: boolean; bytesSent: number }>((resolve) => {
        const onAbort = () => {
          settleTurn(false, false);
          // Close and immediately re-warm clean socket so buffered tail audio from aborted phrase never bleeds
          closeSocketOnly();
          if (!closed) {
            void ensureConnected(voiceId);
          }
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        const safetyTimer = setTimeout(() => {
          const produced = Boolean(activeTurn && activeTurn.bytesSent > 0);
          settleTurn(produced, produced);
        }, 10_000);

        activeTurn = {
          onChunk,
          onEndTurn,
          bytesSent: 0,
          settled: false,
          safetyTimer,
          drainTimer: null,
          resolve: (res) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(res);
          },
        };

        try {
          socket.send(
            JSON.stringify({
              text: `${text.trim()} `,
              flush: true,
            }),
          );
        } catch {
          settleTurn(false, false);
          closeSocketOnly();
        }
      });
    },
    cancelActive: () => {
      if (activeTurn) {
        settleTurn(false, false);
        const vId = activeVoiceId;
        closeSocketOnly();
        if (!closed && vId) {
          void ensureConnected(vId);
        }
      }
    },
    close: () => {
      closed = true;
      settleTurn(false, false);
      closeSocketOnly();
    },
  };
}

interface DeepgramAuraLiveBridge {
  warmUp: (model: string) => void;
  sendClause: (params: {
    text: string;
    model: string;
    signal?: AbortSignal;
    onChunk: (mulawChunk: Buffer) => void;
    onEndTurn?: () => void;
  }) => Promise<{ ok: boolean; bytesSent: number }>;
  cancelActive: () => void;
  close: () => void;
}

function createDeepgramAuraLiveBridge(): DeepgramAuraLiveBridge {
  interface AuraTurn {
    onChunk: (mulawChunk: Buffer) => void;
    onEndTurn?: () => void;
    bytesSent: number;
    checkedHeader: boolean;
    settled: boolean;
    firstByteTimer: ReturnType<typeof setTimeout> | null;
    safetyTimer: ReturnType<typeof setTimeout> | null;
    resolve: (res: { ok: boolean; bytesSent: number }) => void;
  }

  let ws: WebSocket | null = null;
  let activeModel = '';
  let connectPromise: Promise<WebSocket | null> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let clearResetTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let clearingPending = 0;
  const turnQueue: AuraTurn[] = [];

  const clearPingTimer = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  const clearBarrierResetTimer = () => {
    if (clearResetTimer) {
      clearTimeout(clearResetTimer);
      clearResetTimer = null;
    }
  };

  const settleTurn = (turn: AuraTurn | undefined, ok: boolean, triggerEnd = false) => {
    if (!turn || turn.settled) return;
    turn.settled = true;
    if (turn.firstByteTimer) clearTimeout(turn.firstByteTimer);
    if (turn.safetyTimer) clearTimeout(turn.safetyTimer);
    turn.firstByteTimer = null;
    turn.safetyTimer = null;
    const idx = turnQueue.indexOf(turn);
    if (idx !== -1) turnQueue.splice(idx, 1);
    if (triggerEnd) turn.onEndTurn?.();
    turn.resolve({ ok, bytesSent: turn.bytesSent });
  };

  const settleAllTurns = (ok: boolean, triggerEnd = false) => {
    while (turnQueue.length > 0) {
      settleTurn(turnQueue[0], ok, triggerEnd);
    }
  };

  const closeSocketOnly = () => {
    clearPingTimer();
    clearBarrierResetTimer();
    connectPromise = null;
    clearingPending = 0;
    if (ws) {
      const s = ws;
      ws = null;
      try {
        if (s.readyState === WebSocket.OPEN) {
          s.send(JSON.stringify({ type: 'Close' }));
        }
        s.close();
      } catch {
        // ignore
      }
    }
  };

  const ensureConnected = (model: string): Promise<WebSocket | null> => {
    const dgKey = getDeepgramApiKey();
    if (closed || !dgKey || !model) return Promise.resolve(null);
    if (ws && ws.readyState === WebSocket.OPEN && activeModel === model) {
      return Promise.resolve(ws);
    }
    if (activeModel && activeModel !== model) {
      settleAllTurns(false, false);
      closeSocketOnly();
    }
    if (connectPromise && activeModel === model) return connectPromise;

    activeModel = model;
    const wsUrl = `wss://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}&encoding=mulaw&sample_rate=8000&container=none`;

    connectPromise = new Promise<WebSocket | null>((resolve) => {
      let opened = false;
      const socket = new WebSocket(wsUrl, {
        headers: { Authorization: `Token ${dgKey}` },
      });
      const handshakeTimer = setTimeout(() => {
        if (!opened) {
          try {
            socket.terminate();
          } catch {
            // ignore
          }
          if (ws === socket) ws = null;
          connectPromise = null;
          resolve(null);
        }
      }, 3500);

      socket.on('open', () => {
        opened = true;
        clearTimeout(handshakeTimer);
        connectPromise = null;
        if (closed || activeModel !== model) {
          try {
            socket.close();
          } catch {
            // ignore
          }
          resolve(null);
          return;
        }
        ws = socket;
        clearPingTimer();
        pingTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            try {
              // Deepgram /v1/speak does not support JSON KeepAlive frames (only STT /v1/listen does);
              // sending {"type":"KeepAlive"} causes an error and closes the TTS socket after turn 1.
              socket.ping();
            } catch {
              // ignore
            }
          }
        }, 5500);
        resolve(socket);
      });

      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          if (clearingPending > 0) return;
          const turn = turnQueue[0];
          if (!turn || turn.settled) return;
          let chunk: Buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          if (!turn.checkedHeader) {
            turn.checkedHeader = true;
            if (chunk.length >= 12 && chunk.subarray(0, 4).toString('ascii') === 'RIFF') {
              const dataMarker = chunk.indexOf('data', 12, 'ascii');
              if (dataMarker >= 12 && dataMarker + 8 <= chunk.length) {
                chunk = chunk.subarray(dataMarker + 8);
              } else if (chunk.length > 44) {
                chunk = chunk.subarray(44);
              }
            }
          }
          if (chunk.length > 0) {
            if (turn.firstByteTimer) {
              clearTimeout(turn.firstByteTimer);
              turn.firstByteTimer = null;
            }
            turn.bytesSent += chunk.length;
            turn.onChunk(chunk);
          }
          return;
        }

        try {
          const msg = JSON.parse(data.toString()) as { type?: string; description?: string; err_msg?: string };
          if (msg.type === 'Cleared') {
            clearingPending = Math.max(0, clearingPending - 1);
            if (clearingPending === 0) clearBarrierResetTimer();
            return;
          }
          if (msg.type === 'Flushed') {
            if (clearingPending > 0) return;
            const turn = turnQueue[0];
            if (turn && !turn.settled) {
              settleTurn(turn, turn.bytesSent > 0, true);
            }
          } else if (msg.type === 'Error') {
            console.warn('Deepgram Aura WS error:', msg.description || msg.err_msg || 'unknown');
            settleAllTurns(false, false);
            closeSocketOnly();
          }
        } catch {
          // ignore non-json metadata
        }
      });

      socket.on('error', () => {
        if (!opened) {
          clearTimeout(handshakeTimer);
          connectPromise = null;
          resolve(null);
        }
      });

      socket.on('close', () => {
        clearTimeout(handshakeTimer);
        if (ws === socket) {
          clearPingTimer();
          clearBarrierResetTimer();
          clearingPending = 0;
          ws = null;
          connectPromise = null;
        }
        while (turnQueue.length > 0) {
          const t = turnQueue[0];
          settleTurn(t, t.bytesSent > 0, t.bytesSent > 0);
        }
      });
    });

    return connectPromise;
  };

  return {
    warmUp: (model: string) => {
      if (getDeepgramApiKey() && model) {
        void ensureConnected(model);
      }
    },
    sendClause: async ({ text, model, signal, onChunk, onEndTurn }) => {
      const cleanClause = text.trim();
      if (closed || signal?.aborted || !model || !cleanClause) return { ok: false, bytesSent: 0 };
      let socket = await ensureConnected(model);
      if ((!socket || socket.readyState !== WebSocket.OPEN) && !closed && !signal?.aborted) {
        closeSocketOnly();
        socket = await ensureConnected(model);
      }
      if (!socket || socket.readyState !== WebSocket.OPEN || signal?.aborted) {
        return { ok: false, bytesSent: 0 };
      }

      return new Promise<{ ok: boolean; bytesSent: number }>((resolve) => {
        const turn: AuraTurn = {
          onChunk,
          onEndTurn,
          bytesSent: 0,
          checkedHeader: false,
          settled: false,
          firstByteTimer: null,
          safetyTimer: null,
          resolve: (res) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(res);
          },
        };

        const onAbort = () => {
          const hadOpenSocket = Boolean(ws && ws.readyState === WebSocket.OPEN);
          if (hadOpenSocket) {
            clearingPending += 1;
            clearBarrierResetTimer();
            clearResetTimer = setTimeout(() => {
              clearingPending = 0;
            }, 600);
          }
          settleTurn(turn, false, false);
          if (hadOpenSocket && ws) {
            try {
              ws.send(JSON.stringify({ type: 'Clear' }));
            } catch {
              // ignore
            }
          }
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        // Fast first-byte watchdog: if a persistent Aura WS silently went stale between turns,
        // recycle the socket after 2.5s so HTTP streaming takes over immediately instead of stalling 10s.
        turn.firstByteTimer = setTimeout(() => {
          if (!turn.settled && turn.bytesSent === 0) {
            settleTurn(turn, false, false);
            closeSocketOnly();
          }
        }, 2500);

        turn.safetyTimer = setTimeout(() => {
          settleTurn(turn, turn.bytesSent > 0, turn.bytesSent > 0);
        }, 10_000);

        turnQueue.push(turn);

        try {
          socket.send(JSON.stringify({ type: 'Speak', text: cleanClause }));
          socket.send(JSON.stringify({ type: 'Flush' }));
        } catch {
          settleTurn(turn, false, false);
          closeSocketOnly();
        }
      });
    },
    cancelActive: () => {
      const hadActive = turnQueue.length > 0;
      const hadOpenSocket = Boolean(ws && ws.readyState === WebSocket.OPEN);
      if (hadActive && hadOpenSocket) {
        clearingPending += 1;
        clearBarrierResetTimer();
        clearResetTimer = setTimeout(() => {
          clearingPending = 0;
        }, 600);
      }
      settleAllTurns(false, false);
      if (hadActive && hadOpenSocket && ws) {
        try {
          ws.send(JSON.stringify({ type: 'Clear' }));
        } catch {
          // ignore
        }
      }
    },
    close: () => {
      closed = true;
      settleAllTurns(false, false);
      closeSocketOnly();
    },
  };
}

async function deliverMulawFallbackIfNeeded(params: {
  callSid: string;
  sentToTwilio: boolean;
  mulawChunks: Buffer[];
  baseUrl?: string;
  metaToken?: string;
  flushTail?: boolean;
}) {
  const { callSid, sentToTwilio, mulawChunks, baseUrl, metaToken, flushTail = true } = params;
  if (sentToTwilio) {
    if (flushTail) {
      flushTwilioStreamTail(callSid);
    }
    return;
  }
  if (!isPstnCallId(callSid) || !baseUrl || mulawChunks.length === 0) return;
  const fullMulaw = applyMulawEdgeFade(Buffer.concat(mulawChunks), {
    fadeInSamples: 80,
    fadeOutSamples: 112,
  });
  if (fullMulaw.length === 0) return;
  const wavBuf = mulawBufferToWav(fullMulaw);
  const clipId = storeClip(wavBuf, 'audio/wav', fullMulaw);
  const audioUrl = buildAudioUrl(baseUrl, clipId, 'audio/wav', metaToken);
  await pushAudioToLiveCall({ providerCallId: callSid, clipId, audioUrl, baseUrl, metaToken });
}

async function streamTextToCallAndBrowser(params: {
  text: string;
  voiceProvider: string;
  voiceId?: string;
  stylePrompt?: string;
  baseVoiceName?: string;
  callSid: string;
  baseUrl?: string;
  browserWs?: WebSocket | null;
  sendPreviewToBrowser: boolean;
  signal?: AbortSignal;
  continueTurn?: boolean;
  cartesiaBridge?: CartesiaLiveBridge | null;
  elevenLabsBridge?: ElevenLabsLiveBridge | null;
  deepgramAuraBridge?: DeepgramAuraLiveBridge | null;
}): Promise<{ provider: string; estimatedCostCents: number; audioDurationMs?: number; aborted?: boolean }> {
  const {
    text,
    voiceProvider,
    voiceId,
    stylePrompt,
    baseVoiceName,
    callSid,
    baseUrl,
    browserWs,
    sendPreviewToBrowser,
    signal,
    continueTurn = false,
    cartesiaBridge,
    elevenLabsBridge,
    deepgramAuraBridge,
  } = params;
  const cleanText = text.trim();
  if (!cleanText || signal?.aborted) {
    return { provider: voiceProvider, estimatedCostCents: 0, aborted: Boolean(signal?.aborted) };
  }
  const charCount = cleanText.length;
  const metaToken = signClipMeta({
    text: cleanText,
    voiceProvider,
    voiceId,
    stylePrompt,
    baseVoiceName,
  });
  const canStreamContinuous =
    Boolean(twilioLiveStreams.get(callSid)?.bidirectional) || callSid === 'local';
  const effectiveContinue =
    continueTurn && canStreamContinuous && voiceProvider === 'cartesia' && Boolean(cartesiaBridge);

  // 1. Cartesia Sonic 3 raw 8kHz mu-law persistent WebSocket streaming (~50-90ms first chunk, HTTP fallback)
  if (voiceProvider === 'cartesia' && process.env.CARTESIA_API_KEY && voiceId) {
    const cartesiaKey = stripWrappingQuotes(process.env.CARTESIA_API_KEY);
    const sonic3Text = formatTtsTextForProvider(cleanText, 'cartesia', 'sonic-3');
    const sonic2Text = formatTtsTextForProvider(cleanText, 'cartesia', 'sonic-2');

    if (cartesiaBridge && canStreamContinuous) {
      let bridgeBytesSent = 0;
      const bridgeRes = await cartesiaBridge.sendClause({
        text: sonic3Text,
        voiceId,
        continueTurn: effectiveContinue,
        signal,
        onChunk: (chunk) => {
          bridgeBytesSent += chunk.length;
          emitMulawChunkToTargets({
            callSid,
            mulawChunk: chunk,
            browserWs,
            sendPreviewToBrowser,
          });
        },
        onEndTurn: () => {
          flushTwilioStreamTail(callSid);
        },
      });
      if (signal?.aborted) {
        return { provider: 'cartesia', estimatedCostCents: 0, aborted: true };
      }
      if (bridgeRes.ok) {
        return {
          provider: 'cartesia',
          estimatedCostCents: Number(((charCount / 1000) * 4.0).toFixed(3)),
          audioDurationMs: Math.round(Math.max(bridgeBytesSent, bridgeRes.bytesSent) / 8),
        };
      }
    }

    const collectedMulaw: Buffer[] = [];
    let sentToTwilio = false;
    let streamedAnyChunk = false;
    let wsBytesSent = 0;

    const tryCartesiaOneShotWs = (modelId: 'sonic-3' | 'sonic-2', apiVersion: string) =>
      new Promise<boolean>((resolve) => {
        let settled = false;
        const contextId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
        const wsUrl = `wss://api.cartesia.ai/tts/websocket?api_key=${encodeURIComponent(cartesiaKey)}&cartesia_version=${apiVersion}`;
        const ttsWs = new WebSocket(wsUrl);

        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(safetyTimer);
          signal?.removeEventListener('abort', onAbort);
          try {
            if (ttsWs.readyState === WebSocket.OPEN) {
              if (signal?.aborted) {
                ttsWs.send(JSON.stringify({ context_id: contextId, cancel: true }));
              }
              ttsWs.close();
            } else if (ttsWs.readyState === WebSocket.CONNECTING) {
              ttsWs.terminate();
            }
          } catch {
            // ignore
          }
          resolve(ok);
        };

        const onAbort = () => finish(false);
        signal?.addEventListener('abort', onAbort, { once: true });
        const safetyTimer = setTimeout(() => finish(streamedAnyChunk), 12_000);

        ttsWs.on('open', () => {
          if (signal?.aborted) {
            finish(false);
            return;
          }
          ttsWs.send(
            JSON.stringify({
              model_id: modelId,
              transcript: modelId === 'sonic-2' ? sonic2Text : sonic3Text,
              voice: { mode: 'id', id: voiceId },
              language: 'en',
              context_id: contextId,
              output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
              continue: false,
            }),
          );
        });

        ttsWs.on('message', (raw) => {
          if (signal?.aborted) {
            finish(false);
            return;
          }
          try {
            const msg = JSON.parse(raw.toString()) as {
              type?: string;
              data?: string;
              done?: boolean;
              error?: string;
            };
            if (msg.data) {
              const chunk = Buffer.from(msg.data, 'base64');
              if (chunk.length > 0) {
                streamedAnyChunk = true;
                wsBytesSent += chunk.length;
                const streamed = emitMulawChunkToTargets({
                  callSid,
                  mulawChunk: chunk,
                  browserWs,
                  sendPreviewToBrowser,
                });
                if (streamed) sentToTwilio = true;
                else if (isPstnCallId(callSid)) collectedMulaw.push(chunk);
              }
            }
            if (msg.done || msg.type === 'done') {
              finish(streamedAnyChunk);
            } else if (msg.type === 'error') {
              finish(false);
            }
          } catch {
            // ignore non-json message
          }
        });

        ttsWs.on('error', () => finish(false));
        ttsWs.on('close', () => finish(streamedAnyChunk));
      });

    let wsCompleted = await tryCartesiaOneShotWs('sonic-3', '2025-04-16');
    if (!wsCompleted && !streamedAnyChunk && !signal?.aborted) {
      wsCompleted = await tryCartesiaOneShotWs('sonic-2', '2024-11-13');
    }

    if (signal?.aborted) {
      return { provider: 'cartesia', estimatedCostCents: 0, aborted: true };
    }
    if (wsCompleted) {
      await deliverMulawFallbackIfNeeded({
        callSid,
        sentToTwilio,
        mulawChunks: collectedMulaw,
        baseUrl,
        metaToken,
        flushTail: !effectiveContinue,
      });
      return {
        provider: 'cartesia',
        estimatedCostCents: Number(((charCount / 1000) * 4.0).toFixed(3)),
        audioDurationMs: Math.round(wsBytesSent / 8),
      };
    }

    let resp = await fetch('https://api.cartesia.ai/tts/bytes', {
      method: 'POST',
      headers: {
        'X-API-Key': cartesiaKey,
        'Cartesia-Version': '2025-04-16',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model_id: 'sonic-3',
        transcript: sonic3Text,
        voice: { mode: 'id', id: voiceId },
        output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
      }),
      signal,
    });
    if (!resp.ok && (resp.status === 400 || resp.status === 404 || resp.status === 422)) {
      resp = await fetch('https://api.cartesia.ai/tts/bytes', {
        method: 'POST',
        headers: {
          'X-API-Key': cartesiaKey,
          'Cartesia-Version': '2024-11-13',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model_id: 'sonic-2',
          transcript: sonic2Text,
          voice: { mode: 'id', id: voiceId },
          output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
        }),
        signal,
      });
    }
    if (!resp.ok || !resp.body) {
      throw new Error(`Cartesia stream failed (${resp.status})`);
    }
    const reader = resp.body.getReader();
    const httpCollectedMulaw: Buffer[] = [];
    let httpSentToTwilio = false;
    let httpBytesSent = 0;
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return { provider: 'cartesia', estimatedCostCents: 0, aborted: true };
      }
      const { done, value } = await reader.read();
      if (done || signal?.aborted) break;
      if (value && value.byteLength > 0) {
        const chunk = Buffer.from(value);
        httpBytesSent += chunk.length;
        const streamed = emitMulawChunkToTargets({
          callSid,
          mulawChunk: chunk,
          browserWs,
          sendPreviewToBrowser,
        });
        if (streamed) httpSentToTwilio = true;
        else if (isPstnCallId(callSid)) httpCollectedMulaw.push(chunk);
      }
    }
    if (signal?.aborted) {
      return { provider: 'cartesia', estimatedCostCents: 0, aborted: true };
    }
    await deliverMulawFallbackIfNeeded({
      callSid,
      sentToTwilio: httpSentToTwilio,
      mulawChunks: httpCollectedMulaw,
      baseUrl,
      metaToken,
      flushTail: !effectiveContinue,
    });
    return {
      provider: 'cartesia',
      estimatedCostCents: Number(((charCount / 1000) * 4.0).toFixed(3)),
      audioDurationMs: Math.round(httpBytesSent / 8),
    };
  }

  // 2. ElevenLabs WebSocket streaming 8kHz mu-law (persistent per-call bridge -> one-shot WS -> HTTP fallback)
  if (voiceProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY && voiceId) {
    const elevenKey = stripWrappingQuotes(process.env.ELEVENLABS_API_KEY);
    const elevenText = formatTtsTextForProvider(cleanText, 'elevenlabs');
    if (elevenLabsBridge && canStreamContinuous) {
      let bridgeBytesSent = 0;
      const bridgeRes = await elevenLabsBridge.sendClause({
        text: elevenText,
        voiceId,
        continueTurn,
        signal,
        onChunk: (chunk) => {
          bridgeBytesSent += chunk.length;
          emitMulawChunkToTargets({
            callSid,
            mulawChunk: chunk,
            browserWs,
            sendPreviewToBrowser,
          });
        },
        onEndTurn: () => {
          flushTwilioStreamTail(callSid);
        },
      });
      if (signal?.aborted) {
        return { provider: 'elevenlabs', estimatedCostCents: 0, aborted: true };
      }
      if (bridgeRes.ok) {
        return {
          provider: 'elevenlabs',
          estimatedCostCents: Number(((charCount / 1000) * 15.0).toFixed(3)),
          audioDurationMs: Math.round(Math.max(bridgeBytesSent, bridgeRes.bytesSent) / 8),
        };
      }
    }

    const collectedMulaw: Buffer[] = [];
    let sentToTwilio = false;
    let streamedAnyChunk = false;
    let wsBytesSent = 0;

    const wsCompleted = await new Promise<boolean>((resolve) => {
      let settled = false;
      const wsUrl = `wss://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream-input?model_id=eleven_flash_v2_5&output_format=ulaw_8000`;
      const ttsWs = new WebSocket(wsUrl, {
        headers: { 'xi-api-key': elevenKey },
      });

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        signal?.removeEventListener('abort', onAbort);
        try {
          if (ttsWs.readyState === WebSocket.OPEN) {
            ttsWs.close();
          } else if (ttsWs.readyState === WebSocket.CONNECTING) {
            ttsWs.terminate();
          }
        } catch {
          // ignore
        }
        resolve(ok);
      };

      const onAbort = () => finish(false);
      signal?.addEventListener('abort', onAbort, { once: true });
      const safetyTimer = setTimeout(() => finish(streamedAnyChunk), 12_000);

      ttsWs.on('open', () => {
        if (signal?.aborted) {
          finish(false);
          return;
        }
        ttsWs.send(
          JSON.stringify({
            text: ' ',
            voice_settings: { stability: 0.45, similarity_boost: 0.75, style: 0 },
            generation_config: { chunk_length_schedule: [50, 90, 140, 200] },
          }),
        );
        ttsWs.send(
          JSON.stringify({
            text: `${elevenText} `,
            flush: true,
          }),
        );
        ttsWs.send(JSON.stringify({ text: '' }));
      });

      ttsWs.on('message', (raw) => {
        if (signal?.aborted) {
          finish(false);
          return;
        }
        try {
          const msg = JSON.parse(raw.toString()) as {
            audio?: string | null;
            isFinal?: boolean;
            error?: string;
          };
          if (typeof msg.audio === 'string' && msg.audio.length > 0) {
            const chunk = Buffer.from(msg.audio, 'base64');
            if (chunk.length > 0) {
              streamedAnyChunk = true;
              wsBytesSent += chunk.length;
              const streamed = emitMulawChunkToTargets({
                callSid,
                mulawChunk: chunk,
                browserWs,
                sendPreviewToBrowser,
              });
              if (streamed) sentToTwilio = true;
              else if (isPstnCallId(callSid)) collectedMulaw.push(chunk);
            }
          }
          if (msg.isFinal) {
            finish(streamedAnyChunk);
          } else if (msg.error) {
            finish(false);
          }
        } catch {
          // ignore non-json message
        }
      });

      ttsWs.on('error', () => finish(false));
      ttsWs.on('close', () => finish(streamedAnyChunk));
    });

    if (signal?.aborted) {
      return { provider: 'elevenlabs', estimatedCostCents: 0, aborted: true };
    }
    if (wsCompleted) {
      await deliverMulawFallbackIfNeeded({
        callSid,
        sentToTwilio,
        mulawChunks: collectedMulaw,
        baseUrl,
        metaToken,
        flushTail: !effectiveContinue,
      });
      return {
        provider: 'elevenlabs',
        estimatedCostCents: Number(((charCount / 1000) * 15.0).toFixed(3)),
        audioDurationMs: Math.round(wsBytesSent / 8),
      };
    }

    const resp = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=ulaw_8000`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': elevenKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: elevenText,
          model_id: 'eleven_flash_v2_5',
        }),
        signal,
      },
    );
    if (!resp.ok || !resp.body) {
      throw new Error(`ElevenLabs stream failed (${resp.status})`);
    }
    const reader = resp.body.getReader();
    const httpCollectedMulaw: Buffer[] = [];
    let httpSentToTwilio = false;
    let httpBytesSent = 0;
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return { provider: 'elevenlabs', estimatedCostCents: 0, aborted: true };
      }
      const { done, value } = await reader.read();
      if (done || signal?.aborted) break;
      if (value && value.byteLength > 0) {
        const chunk = Buffer.from(value);
        httpBytesSent += chunk.length;
        const streamed = emitMulawChunkToTargets({
          callSid,
          mulawChunk: chunk,
          browserWs,
          sendPreviewToBrowser,
        });
        if (streamed) httpSentToTwilio = true;
        else if (isPstnCallId(callSid)) httpCollectedMulaw.push(chunk);
      }
    }
    if (signal?.aborted) {
      return { provider: 'elevenlabs', estimatedCostCents: 0, aborted: true };
    }
    await deliverMulawFallbackIfNeeded({
      callSid,
      sentToTwilio: httpSentToTwilio,
      mulawChunks: httpCollectedMulaw,
      baseUrl,
      metaToken,
      flushTail: !effectiveContinue,
    });
    return {
      provider: 'elevenlabs',
      estimatedCostCents: Number(((charCount / 1000) * 15.0).toFixed(3)),
      audioDurationMs: Math.round(httpBytesSent / 8),
    };
  }

  // 3. Fish Audio streaming 8kHz PCM16 -> mu-law
  if (voiceProvider === 'fish-audio' && process.env.FISH_AUDIO_API_KEY && voiceId) {
    const fishText = formatTtsTextForProvider(cleanText, 'fish-audio');
    const resp = await fetch('https://api.fish.audio/v1/tts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.FISH_AUDIO_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: fishText,
        reference_id: voiceId,
        format: 'pcm',
        sample_rate: 8000,
        latency: 'balanced',
      }),
      signal,
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`Fish Audio stream failed (${resp.status})`);
    }
    const reader = resp.body.getReader();
    let leftover = Buffer.alloc(0);
    const collectedMulaw: Buffer[] = [];
    let sentToTwilio = false;
    let fishBytesSent = 0;
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return { provider: 'fish-audio', estimatedCostCents: 0, aborted: true };
      }
      const { done, value } = await reader.read();
      if (done || signal?.aborted) break;
      if (!value || value.byteLength === 0) continue;
      const combined = leftover.length > 0 ? Buffer.concat([leftover, Buffer.from(value)]) : Buffer.from(value);
      const evenLen = combined.length - (combined.length % 2);
      leftover = combined.subarray(evenLen);
      if (evenLen > 0) {
        const sampleCount = evenLen / 2;
        const int16 = new Int16Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) {
          int16[i] = combined.readInt16LE(i * 2);
        }
        const mulawChunk = pcm16ToMulaw(int16);
        fishBytesSent += mulawChunk.length;
        const streamed = emitMulawChunkToTargets({
          callSid,
          mulawChunk,
          browserWs,
          sendPreviewToBrowser,
        });
        if (streamed) sentToTwilio = true;
        else if (isPstnCallId(callSid)) collectedMulaw.push(mulawChunk);
      }
    }
    if (signal?.aborted) {
      return { provider: 'fish-audio', estimatedCostCents: 0, aborted: true };
    }
    await deliverMulawFallbackIfNeeded({
      callSid,
      sentToTwilio,
      mulawChunks: collectedMulaw,
      baseUrl,
      metaToken,
      flushTail: !effectiveContinue,
    });
    return {
      provider: 'fish-audio',
      estimatedCostCents: Number(((charCount / 1000) * 1.5).toFixed(3)),
      audioDurationMs: Math.round(fishBytesSent / 8),
    };
  }

  // 4. Standard Voice Engine streaming (Gemini TTS with automatic Deepgram Aura-2 spike failover)
  const hasActiveCloneVoice = Boolean(
    voiceId &&
      ((voiceProvider === 'fish-audio' && process.env.FISH_AUDIO_API_KEY) ||
        (voiceProvider === 'cartesia' && process.env.CARTESIA_API_KEY) ||
        (voiceProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY) ||
        (voiceProvider === 'self-hosted' && process.env.SELF_HOSTED_TTS_URL)),
  );
  const dgKey = getDeepgramApiKey();

  const streamDeepgramAuraTts = async (): Promise<{
    provider: string;
    estimatedCostCents: number;
    audioDurationMs?: number;
    aborted?: boolean;
  }> => {
    const dgText = formatTtsTextForProvider(cleanText, 'deepgram') || cleanText;
    const { primary, fallback } = resolveDeepgramAuraModel(voiceId, baseVoiceName);
    if (deepgramAuraBridge && canStreamContinuous) {
      for (const wsModel of [primary, fallback]) {
        let wsBytesSent = 0;
        const wsRes = await deepgramAuraBridge.sendClause({
          text: dgText,
          model: wsModel,
          signal,
          onChunk: (chunk) => {
            wsBytesSent += chunk.length;
            emitMulawChunkToTargets({
              callSid,
              mulawChunk: chunk,
              browserWs,
              sendPreviewToBrowser,
            });
          },
          onEndTurn: () => {
            flushTwilioStreamTail(callSid);
          },
        });
        if (signal?.aborted) {
          return { provider: 'deepgram-aura', estimatedCostCents: 0, aborted: true };
        }
        if (wsRes.ok) {
          return {
            provider: 'deepgram-aura',
            estimatedCostCents: Number(((charCount / 1000) * 3.0).toFixed(3)),
            audioDurationMs: Math.round(Math.max(wsBytesSent, wsRes.bytesSent) / 8),
          };
        }
      }
    }
    const models = [primary, fallback, 'aura-asteria-en'];
    let resp: globalThis.Response | null = null;
    let lastStatus = 500;

    for (const model of models) {
      const candidate = await fetch(
        `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}&encoding=mulaw&sample_rate=8000&container=none`,
        {
          method: 'POST',
          headers: {
            Authorization: `Token ${dgKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ text: dgText }),
          signal,
        },
      );
      if (candidate.ok && candidate.body) {
        resp = candidate;
        break;
      }
      lastStatus = candidate.status;
      if (candidate.status !== 400 && candidate.status !== 404 && candidate.status !== 422) {
        throw new Error(`Deepgram Aura stream failed (${candidate.status})`);
      }
    }

    if (!resp || !resp.body) {
      throw new Error(`Deepgram Aura stream failed (${lastStatus})`);
    }

    const reader = resp.body.getReader();
    const dgCollectedMulaw: Buffer[] = [];
    let dgSentToTwilio = false;
    let dgBytesSent = 0;
    let checkedFirstChunkHeader = false;

    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return { provider: 'deepgram-aura', estimatedCostCents: 0, aborted: true };
      }
      const { done, value } = await reader.read();
      if (done || signal?.aborted) break;
      if (value && value.byteLength > 0) {
        let chunk: Buffer = Buffer.from(value);
        if (!checkedFirstChunkHeader) {
          checkedFirstChunkHeader = true;
          if (chunk.length >= 12 && chunk.subarray(0, 4).toString('ascii') === 'RIFF') {
            const dataMarker = chunk.indexOf('data', 12, 'ascii');
            if (dataMarker >= 12 && dataMarker + 8 <= chunk.length) {
              chunk = chunk.subarray(dataMarker + 8);
            } else if (chunk.length > 44) {
              chunk = chunk.subarray(44);
            }
          }
        }
        if (chunk.length === 0) continue;
        dgBytesSent += chunk.length;
        const streamed = emitMulawChunkToTargets({
          callSid,
          mulawChunk: chunk,
          browserWs,
          sendPreviewToBrowser,
        });
        if (streamed) dgSentToTwilio = true;
        else if (isPstnCallId(callSid)) dgCollectedMulaw.push(chunk);
      }
    }
    if (signal?.aborted) {
      return { provider: 'deepgram-aura', estimatedCostCents: 0, aborted: true };
    }
    await deliverMulawFallbackIfNeeded({
      callSid,
      sentToTwilio: dgSentToTwilio,
      mulawChunks: dgCollectedMulaw,
      baseUrl,
      metaToken,
      flushTail: !effectiveContinue,
    });
    return {
      provider: 'deepgram-aura',
      estimatedCostCents: Number(((charCount / 1000) * 3.0).toFixed(3)),
      audioDurationMs: Math.round(dgBytesSent / 8),
    };
  };

  if (voiceProvider === 'deepgram-aura' && dgKey) {
    return streamDeepgramAuraTts();
  }

  if (!hasActiveCloneVoice) {
    if (dgKey && (Date.now() < geminiTtsCooldownUntil || !process.env.GEMINI_API_KEY)) {
      return streamDeepgramAuraTts();
    }
    if (process.env.GEMINI_API_KEY) {
      const collectedMulaw: Buffer[] = [];
      let sentToTwilio = false;
      let hadChunks = false;
      let geminiBytesSent = 0;
      try {
        const chosenVoice =
          baseVoiceName && ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(baseVoiceName)
            ? baseVoiceName
            : 'Charon';
        const hasLaughter = /\[laughter\]/i.test(cleanText);
        const streamModel = hasLaughter ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts';
        const streamGeminiText = formatTtsTextForProvider(
          cleanText,
          'gemini-voice-design',
          hasLaughter ? 'gemini-flash' : 'gemini-lite',
        );
        const responseStream = await ttsAi.models.generateContentStream({
          model: streamModel,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: streamGeminiText,
                  speechMetadata: {
                    style: stylePrompt || 'Warm, clear, conversational business owner tone',
                  },
                } as { text: string },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: chosenVoice },
              },
            },
          },
        });
        const pcmState = { leftover: Buffer.alloc(0) };

        for await (const chunk of responseStream) {
          if (signal?.aborted) {
            return { provider: 'gemini-voice-design', estimatedCostCents: 0, aborted: true };
          }
          const b64 = chunk.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
          if (!b64) continue;
          const rawChunk = Buffer.from(b64, 'base64');
          if (rawChunk.length === 0) continue;
          hadChunks = true;
          // Guard in case first chunk carries a 44-byte RIFF header
          const pcmData =
            rawChunk.length > 44 && rawChunk.subarray(0, 4).toString('ascii') === 'RIFF'
              ? rawChunk.subarray(44)
              : rawChunk;
          const mulawChunk = pcm24kChunkToMulaw8k(pcmData, pcmState);
          if (mulawChunk.length > 0) {
            if (signal?.aborted) {
              return { provider: 'gemini-voice-design', estimatedCostCents: 0, aborted: true };
            }
            geminiBytesSent += mulawChunk.length;
            const streamed = emitMulawChunkToTargets({
              callSid,
              mulawChunk,
              browserWs,
              sendPreviewToBrowser,
            });
            if (streamed) sentToTwilio = true;
            else if (isPstnCallId(callSid)) collectedMulaw.push(mulawChunk);
          }
        }
        if (signal?.aborted) {
          return { provider: 'gemini-voice-design', estimatedCostCents: 0, aborted: true };
        }
        if (hadChunks) {
          await deliverMulawFallbackIfNeeded({
            callSid,
            sentToTwilio,
            mulawChunks: collectedMulaw,
            baseUrl,
            metaToken,
            flushTail: !effectiveContinue,
          });
          return {
            provider: 'gemini-voice-design',
            estimatedCostCents: Number(((charCount / 1000) * 0.5).toFixed(3)),
            audioDurationMs: Math.round(geminiBytesSent / 8),
          };
        }
      } catch (streamErr) {
        if (signal?.aborted) {
          return { provider: 'gemini-voice-design', estimatedCostCents: 0, aborted: true };
        }
        if (hadChunks) {
          await deliverMulawFallbackIfNeeded({
            callSid,
            sentToTwilio,
            mulawChunks: collectedMulaw,
            baseUrl,
            metaToken,
            flushTail: !effectiveContinue,
          });
          return {
            provider: 'gemini-voice-design',
            estimatedCostCents: Number(((charCount / 1000) * 0.5).toFixed(3)),
            audioDurationMs: Math.round(geminiBytesSent / 8),
          };
        }
        if (isTransientGeminiError(streamErr)) {
          geminiTtsCooldownUntil = Date.now() + 90_000;
          if (dgKey) {
            console.warn('Gemini streaming TTS transient spike; failing over to Deepgram Aura-2.');
            return streamDeepgramAuraTts();
          }
        }
        console.warn('Gemini streaming TTS fallback to unary:', streamErr instanceof Error ? streamErr.message : streamErr);
      }
    }
  }

  if (signal?.aborted) {
    return { provider: voiceProvider, estimatedCostCents: 0, aborted: true };
  }

  // Unary TTS fallback -> 8kHz mu-law (+ TwiML fallback if WS inactive)
  const clip = await synthesizeVoiceClip({
    text: cleanText,
    voiceProvider,
    voiceId,
    stylePrompt,
    baseVoiceName,
  });
  if (signal?.aborted) {
    return { provider: clip.provider, estimatedCostCents: 0, aborted: true };
  }
  const mulawBuf = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
  const streamed = emitMulawChunkToTargets({
    callSid,
    mulawChunk: mulawBuf,
    browserWs,
    sendPreviewToBrowser,
  });
  if (streamed) {
    if (!effectiveContinue) {
      flushTwilioStreamTail(callSid);
    }
  } else if (isPstnCallId(callSid) && baseUrl) {
    const clipId = storeClip(clip.buffer, clip.mimeType, mulawBuf);
    const audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, metaToken);
    await pushAudioToLiveCall({ providerCallId: callSid, clipId, audioUrl, baseUrl, metaToken });
  }
  return {
    provider: clip.provider,
    estimatedCostCents: clip.estimatedCostCents,
    audioDurationMs: Math.round(mulawBuf.length / 8),
  };
}

function analyzeAndNormalizeS2sWav(wavBuffer: Buffer): {
  ok: boolean;
  wavBuffer: Buffer;
  durationMs: number;
  rms: number;
  rawHash: string;
  reason?: string;
} {
  const rawHash = crypto.createHash('sha256').update(wavBuffer).digest('hex').slice(0, 24);
  if (wavBuffer.length < 44 || wavBuffer.subarray(0, 4).toString('ascii') !== 'RIFF') {
    return { ok: false, wavBuffer, durationMs: 0, rms: 0, rawHash, reason: 'invalid-wav' };
  }
  const numChannels = Math.max(1, wavBuffer.readUInt16LE(22) || 1);
  const sampleRate = wavBuffer.readUInt32LE(24) || 16000;
  const bitsPerSample = wavBuffer.readUInt16LE(34) || 16;
  if (bitsPerSample !== 16) {
    return {
      ok: true,
      wavBuffer,
      durationMs: Math.round(
        ((wavBuffer.length - 44) / Math.max(1, (sampleRate * numChannels * bitsPerSample) / 8)) * 1000,
      ),
      rms: 0.05,
      rawHash,
    };
  }

  // Locate the real 'data' subchunk rather than assuming offset 44
  let dataOffset = 12;
  let dataSize = 0;
  while (dataOffset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.subarray(dataOffset, dataOffset + 4).toString('ascii');
    const chunkSize = wavBuffer.readUInt32LE(dataOffset + 4);
    if (chunkId === 'data') {
      dataOffset += 8;
      dataSize = Math.min(chunkSize, wavBuffer.length - dataOffset);
      break;
    }
    dataOffset += 8 + chunkSize + (chunkSize % 2);
  }
  if (dataSize < 2) {
    return { ok: false, wavBuffer, durationMs: 0, rms: 0, rawHash, reason: 'empty-audio' };
  }

  const bytesPerSampleFrame = numChannels * 2;
  const frameCount = Math.floor(dataSize / bytesPerSampleFrame);
  const bytesPerSec = sampleRate * bytesPerSampleFrame;
  const rawDurationMs = Math.round((dataSize / Math.max(1, bytesPerSec)) * 1000);
  if (rawDurationMs < 250) {
    return { ok: false, wavBuffer, durationMs: rawDurationMs, rms: 0, rawHash, reason: 'too-short' };
  }

  // First pass: overall peak & 20ms window RMS for leading/trailing silence trimming
  const winFrames = Math.max(1, Math.round(sampleRate * 0.02));
  let peak = 0;
  const winRms: number[] = [];
  for (let start = 0; start < frameCount; start += winFrames) {
    const end = Math.min(frameCount, start + winFrames);
    let winSumSq = 0;
    let count = 0;
    for (let f = start; f < end; f++) {
      const bytePos = dataOffset + f * bytesPerSampleFrame;
      for (let ch = 0; ch < numChannels; ch++) {
        const s = wavBuffer.readInt16LE(bytePos + ch * 2) / 32768;
        winSumSq += s * s;
        count += 1;
        const abs = s < 0 ? -s : s;
        if (abs > peak) peak = abs;
      }
    }
    winRms.push(Math.sqrt(winSumSq / Math.max(1, count)));
  }

  if (peak < 0.02) {
    return { ok: false, wavBuffer, durationMs: rawDurationMs, rms: 0, rawHash, reason: 'low-energy' };
  }

  // Trim excessive leading/trailing dead air, keeping 220ms lead & 240ms trail for clean consonants
  const trimThresh = Math.max(0.0045, Math.min(0.02, peak * 0.065));
  let firstActiveWin = -1;
  let lastActiveWin = -1;
  for (let w = 0; w < winRms.length; w++) {
    if (winRms[w] >= trimThresh) {
      if (firstActiveWin === -1) firstActiveWin = w;
      lastActiveWin = w;
    }
  }
  if (firstActiveWin === -1 || lastActiveWin === -1) {
    return { ok: false, wavBuffer, durationMs: rawDurationMs, rms: 0, rawHash, reason: 'low-energy' };
  }

  const leadPadFrames = Math.round(sampleRate * 0.22);
  const trailPadFrames = Math.round(sampleRate * 0.24);
  const trimStartFrame = Math.max(0, firstActiveWin * winFrames - leadPadFrames);
  const trimEndFrame = Math.min(frameCount, (lastActiveWin + 1) * winFrames + trailPadFrames);
  const trimmedFrames = trimEndFrame - trimStartFrame;
  const trimmedDataBytes = trimmedFrames * bytesPerSampleFrame;
  const durationMs = Math.round((trimmedDataBytes / Math.max(1, bytesPerSec)) * 1000);
  if (durationMs < 250) {
    return { ok: false, wavBuffer, durationMs, rms: 0, rawHash, reason: 'too-short' };
  }

  const trimStartByte = dataOffset + trimStartFrame * bytesPerSampleFrame;
  const trimmedPcm = wavBuffer.subarray(trimStartByte, trimStartByte + trimmedDataBytes);

  let sumSq = 0;
  let trimmedPeak = 0;
  const totalSamples = trimmedFrames * numChannels;
  for (let i = 0; i < totalSamples; i++) {
    const s = trimmedPcm.readInt16LE(i * 2) / 32768;
    sumSq += s * s;
    const abs = s < 0 ? -s : s;
    if (abs > trimmedPeak) trimmedPeak = abs;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, totalSamples));
  // Drop pure silence, room hum, mic bumps, or faint speaker bleed before calling ElevenLabs
  if (rms < 0.0045 || trimmedPeak < 0.02) {
    return { ok: false, wavBuffer, durationMs, rms, rawHash, reason: 'low-energy' };
  }

  // Smoothly peak-normalize quiet microphone speech toward -3 dBFS (0.70, capped at 4x gain)
  const targetPeak = 0.7;
  const gain = trimmedPeak < 0.45 ? Math.min(4.0, targetPeak / Math.max(0.02, trimmedPeak)) : 1.0;

  // Rebuild clean canonical RIFF/WAVE around the trimmed (and optionally normalized) PCM slice
  const outBuf = Buffer.allocUnsafe(44 + trimmedDataBytes);
  outBuf.write('RIFF', 0, 'ascii');
  outBuf.writeUInt32LE(36 + trimmedDataBytes, 4);
  outBuf.write('WAVE', 8, 'ascii');
  outBuf.write('fmt ', 12, 'ascii');
  outBuf.writeUInt32LE(16, 16);
  outBuf.writeUInt16LE(1, 20);
  outBuf.writeUInt16LE(numChannels, 22);
  outBuf.writeUInt32LE(sampleRate, 24);
  outBuf.writeUInt32LE(bytesPerSec, 28);
  outBuf.writeUInt16LE(bytesPerSampleFrame, 32);
  outBuf.writeUInt16LE(16, 34);
  outBuf.write('data', 36, 'ascii');
  outBuf.writeUInt32LE(trimmedDataBytes, 40);

  if (gain <= 1.05) {
    trimmedPcm.copy(outBuf, 44);
  } else {
    for (let i = 0; i < totalSamples; i++) {
      let val = (trimmedPcm.readInt16LE(i * 2) / 32768) * gain;
      if (val > 0.96) val = 0.96;
      else if (val < -0.96) val = -0.96;
      outBuf.writeInt16LE(Math.round(val < 0 ? val * 32768 : val * 32767), 44 + i * 2);
    }
  }
  return { ok: true, wavBuffer: outBuf, durationMs, rms, rawHash };
}

function getElevenLabsVcLatencyLevel(): number | null {
  const raw = (process.env.ELEVENLABS_VC_LATENCY || '').trim();
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.min(4, parsed));
}

async function fetchElevenLabsS2sStream(params: {
  wavBuffer: Buffer;
  voiceId: string;
  modelId: string;
  endpointPath: 'voice-changer' | 'speech-to-speech';
  removeBackgroundNoise?: boolean;
  signal?: AbortSignal;
}): Promise<globalThis.Response> {
  const { wavBuffer, voiceId, modelId, endpointPath, removeBackgroundNoise = true, signal } = params;
  const speakerBoost = (process.env.ELEVENLABS_VC_SPEAKER_BOOST || '').toLowerCase() === 'true';
  const latency = getElevenLabsVcLatencyLevel();
  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array(wavBuffer)], { type: 'audio/wav' }), 'utterance.wav');
  form.append('model_id', modelId);
  // Disable neural noise isolation only on pristine studio microphones where it can add minor artifacts
  form.append('remove_background_noise', removeBackgroundNoise ? 'true' : 'false');
  form.append(
    'voice_settings',
    JSON.stringify({
      stability: 0.62,
      similarity_boost: 0.78,
      style: 0,
      use_speaker_boost: speakerBoost,
    }),
  );
  const query = new URLSearchParams({ output_format: 'ulaw_8000' });
  // Only forward optimize_streaming_latency (deprecated in ElevenLabs docs) when explicitly overridden via env
  if (latency !== null && latency > 0) {
    query.set('optimize_streaming_latency', String(latency));
  }
  return fetch(
    `https://api.elevenlabs.io/v1/${endpointPath}/${encodeURIComponent(voiceId)}/stream?${query.toString()}`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': stripWrappingQuotes(process.env.ELEVENLABS_API_KEY || ''),
      },
      body: form,
      signal,
    },
  );
}

async function openElevenLabsVoiceChangerStream(params: {
  wavBuffer: Buffer;
  voiceId: string;
  removeBackgroundNoise?: boolean;
  signal?: AbortSignal;
}): Promise<{
  resp: globalThis.Response;
  modelId: string;
  endpointPath: 'voice-changer' | 'speech-to-speech';
  usedFallbackModel: boolean;
}> {
  const { wavBuffer, voiceId, removeBackgroundNoise = true, signal } = params;
  // Prefer ElevenLabs 2026 Voice Changer endpoint & v2 model; keep safe compatibility fallbacks
  const configuredModel = (process.env.ELEVENLABS_STS_MODEL_ID || '').trim();
  const primaryModel = configuredModel || 'eleven_voice_changer_v2';
  const modelCandidates = Array.from(new Set([primaryModel, 'eleven_english_sts_v2']));
  const endpointCandidates: Array<'voice-changer' | 'speech-to-speech'> = [
    'voice-changer',
    'speech-to-speech',
  ];

  let lastStatus = 0;
  let lastErrText = '';
  let lastModel = primaryModel;
  for (let m = 0; m < modelCandidates.length; m++) {
    const modelId = modelCandidates[m];
    lastModel = modelId;
    for (let e = 0; e < endpointCandidates.length; e++) {
      const endpointPath = endpointCandidates[e];
      const resp = await fetchElevenLabsS2sStream({
        wavBuffer,
        voiceId,
        modelId,
        endpointPath,
        removeBackgroundNoise,
        signal,
      });
      if (resp.ok && resp.body) {
        if (endpointPath !== 'voice-changer') {
          console.warn(`[ElevenLabs VC] Using legacy /v1/speech-to-speech endpoint (model=${modelId})`);
        }
        return {
          resp,
          modelId,
          endpointPath,
          usedFallbackModel: m > 0,
        };
      }
      lastStatus = resp.status;
      lastErrText = await resp.text().catch(() => '');
      const isEndpointUnavailable =
        e < endpointCandidates.length - 1 &&
        (resp.status === 404 || resp.status === 405) &&
        !/voice.*not found/i.test(lastErrText);
      if (isEndpointUnavailable) {
        console.warn(`[ElevenLabs VC] /v1/${endpointPath} returned ${resp.status}, retrying /v1/${endpointCandidates[e + 1]}`);
        continue;
      }
      const isModelUnavailable =
        m < modelCandidates.length - 1 &&
        (resp.status === 400 || resp.status === 404 || resp.status === 422) &&
        /model|not found|invalid|unsupported/i.test(lastErrText) &&
        !/voice.*not found/i.test(lastErrText);
      if (isModelUnavailable) {
        console.warn(`[ElevenLabs VC] Model ${modelId} unavailable (${resp.status}), retrying with deprecated fallback ${modelCandidates[m + 1]}`);
        break;
      }
      throw new Error(`ElevenLabs Voice Changer failed (${resp.status}, ${endpointPath}/${modelId}): ${lastErrText.slice(0, 220)}`);
    }
  }
  throw new Error(`ElevenLabs Voice Changer failed (${lastStatus}, ${lastModel}): ${lastErrText.slice(0, 220)}`);
}

async function streamElevenLabsSpeechToSpeech(params: {
  wavBuffer: Buffer;
  voiceId: string;
  callSid: string;
  baseUrl?: string;
  browserWs?: WebSocket | null;
  sendPreviewToBrowser: boolean;
  removeBackgroundNoise?: boolean;
  preChecked?: { ok: true; wavBuffer: Buffer; durationMs: number; rms: number; rawHash: string };
  signal?: AbortSignal;
}): Promise<{
  estimatedCostCents: number;
  audioDurationMs?: number;
  aborted?: boolean;
  skipped?: boolean;
  modelId?: string;
  usedFallbackModel?: boolean;
  endpointPath?: 'voice-changer' | 'speech-to-speech';
}> {
  const {
    wavBuffer: rawWav,
    voiceId,
    callSid,
    baseUrl,
    browserWs,
    sendPreviewToBrowser,
    removeBackgroundNoise = true,
    preChecked,
    signal,
  } = params;
  if (signal?.aborted) return { estimatedCostCents: 0, aborted: true };

  const checked = preChecked || analyzeAndNormalizeS2sWav(rawWav);
  if (!checked.ok) {
    return { estimatedCostCents: 0, skipped: true };
  }

  const { resp, modelId: usedModel, endpointPath, usedFallbackModel } =
    await openElevenLabsVoiceChangerStream({
      wavBuffer: checked.wavBuffer,
      voiceId,
      removeBackgroundNoise,
      signal,
    });
  if (!resp.body) {
    throw new Error(`ElevenLabs Voice Changer returned an empty stream (${usedModel}).`);
  }

  const reader = resp.body.getReader();
  const collectedMulaw: Buffer[] = [];
  let sentToTwilio = false;
  let s2sBytesSent = 0;
  while (true) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => {});
      return { estimatedCostCents: 0, aborted: true };
    }
    const { done, value } = await reader.read();
    if (done || signal?.aborted) break;
    if (value && value.byteLength > 0) {
      const chunk = Buffer.from(value);
      s2sBytesSent += chunk.length;
      const streamed = emitMulawChunkToTargets({
        callSid,
        mulawChunk: chunk,
        browserWs,
        sendPreviewToBrowser,
      });
      if (streamed) sentToTwilio = true;
      else if (isPstnCallId(callSid)) collectedMulaw.push(chunk);
    }
  }
  if (signal?.aborted) return { estimatedCostCents: 0, aborted: true };
  if (sentToTwilio) {
    flushTwilioStreamTail(callSid);
  }
  await deliverMulawFallbackIfNeeded({ callSid, sentToTwilio, mulawChunks: collectedMulaw, baseUrl });
  const approxSec = Math.max(1, checked.durationMs / 1000);
  return {
    estimatedCostCents: Number((approxSec * 0.35).toFixed(3)),
    audioDurationMs: Math.round(s2sBytesSent / 8),
    modelId: usedModel,
    usedFallbackModel,
    endpointPath,
  };
}

const twilioNotifCache = new Map<string, { summary: string; fetchedAt: number }>();

function parseTwilioApiError(rawText: string): { code?: number; message?: string } {
  try {
    const parsed = JSON.parse(rawText) as { code?: number | string; message?: string };
    const codeNum = parsed.code !== undefined ? Number(parsed.code) : undefined;
    return {
      code: Number.isFinite(codeNum) ? codeNum : undefined,
      message: typeof parsed.message === 'string' ? parsed.message : undefined,
    };
  } catch {
    return { message: rawText ? rawText.slice(0, 180) : undefined };
  }
}

async function fetchTwilioCallNotifications(
  laml: LamlCallConfig,
  callSid: string,
  forceFresh = false,
): Promise<string> {
  if (laml.provider === 'signalwire') return '';
  const cached = twilioNotifCache.get(callSid);
  if (!forceFresh && cached && Date.now() - cached.fetchedAt < 3000) {
    return cached.summary;
  }
  try {
    const r = await fetch(
      `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(callSid)}/Notifications.json?PageSize=3`,
      {
        headers: {
          Authorization: laml.authHeader,
        },
      },
    );
    if (!r.ok) return cached?.summary || '';
    const data = (await r.json()) as {
      notifications?: Array<{ error_code?: string; message_text?: string; log?: string }>;
    };
    const errs = (data.notifications || []).filter((n) => n.error_code);
    let summary = '';
    if (errs.length > 0) {
      const first = errs[0];
      let cleanText = first.message_text || '';
      if (cleanText.includes('Msg=')) {
        try {
          const parsed = new URLSearchParams(cleanText);
          cleanText = parsed.get('Msg') || cleanText;
        } catch {
          // keep raw
        }
      }
      summary = `${laml.label} ${first.error_code}${cleanText ? `: ${cleanText.slice(0, 140)}` : ''}`;
    }
    twilioNotifCache.set(callSid, { summary, fetchedAt: Date.now() });
    if (twilioNotifCache.size > 200) {
      const oldestKey = twilioNotifCache.keys().next().value;
      if (oldestKey) twilioNotifCache.delete(oldestKey);
    }
    return summary;
  } catch {
    return cached?.summary || '';
  }
}

async function fetchTwilioCallState(
  laml: LamlCallConfig,
  callSid: string,
  includeNotifications = false,
): Promise<{
  found: boolean;
  isTransient?: boolean;
  mappedStatus: LiveCallRecord['status'];
  rawStatus: string;
  carrierRinging?: boolean;
  hasStartTime?: boolean;
  durationSec: number;
  notificationSummary?: string;
  failureKind?: 'busy' | 'unreachable' | 'no-answer' | 'canceled' | 'failed';
  failureReason?: string;
}> {
  const r = await fetch(
    `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(callSid)}.json`,
    {
      headers: {
        Authorization: laml.authHeader,
      },
    },
  );
  if (r.status === 404) {
    const notificationSummary = includeNotifications
      ? await fetchTwilioCallNotifications(laml, callSid)
      : '';
    return {
      found: false,
      mappedStatus: 'completed',
      rawStatus: 'not-found',
      durationSec: 0,
      notificationSummary,
    };
  }
  if (!r.ok) {
    const isTransient = r.status === 429 || r.status === 408 || r.status >= 500;
    return {
      found: isTransient,
      isTransient,
      // NEVER falsely flip a ringing call to 'active' on a transient HTTP error!
      mappedStatus: isTransient ? 'ringing' : 'completed',
      rawStatus: isTransient ? 'lookup-pending' : `http-${r.status}`,
      durationSec: 0,
    };
  }
  const data = (await r.json()) as {
    status?: string;
    duration?: string | number;
    start_time?: string | null;
  };
  const raw = (data.status || '').toLowerCase();
  const hasStartTime = Boolean(data.start_time && String(data.start_time).trim());
  const mapped: LiveCallRecord['status'] =
    raw === 'in-progress' || raw === 'answered'
      ? 'active'
      : raw === 'completed'
        ? 'completed'
        : raw === 'busy' || raw === 'no-answer' || raw === 'failed' || raw === 'canceled'
          ? 'failed'
          : 'ringing';
  const notificationSummary = includeNotifications
    ? await fetchTwilioCallNotifications(laml, callSid)
    : '';
  const outcome =
    mapped === 'failed'
      ? classifyCarrierOutcome({ rawStatus: raw, detail: notificationSummary })
      : {};
  return {
    found: true,
    mappedStatus: mapped,
    rawStatus: raw,
    carrierRinging: raw === 'ringing',
    hasStartTime,
    durationSec: Number(data.duration || 0) || 0,
    notificationSummary,
    failureKind: outcome.failureKind,
    failureReason: outcome.failureReason,
  };
}

function notifyEngineNotice(callSid: string, message: string) {
  const browserSession = browserLiveSessions.get(callSid);
  if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
    browserSession.ws.send(JSON.stringify({ type: 'engine_notice', message }));
  }
}

function notifyTwilioLinked(callSid: string) {
  const browserSession = browserLiveSessions.get(callSid);
  if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
    browserSession.ws.send(JSON.stringify({ type: 'twilio_stream_status', connected: true }));
  }
}

function notifyBrowserCallEnded(
  callSid: string,
  status: 'completed' | 'failed',
  rawStatus: string,
  message: string,
  provider: 'twilio' | 'telnyx' | 'signalwire' | 'local-preview' = 'twilio',
) {
  const rec = liveCallStore.get(callSid);
  if (rec) {
    clearPendingRetry(rec);
    rec.status = status;
    rec.updatedAt = Date.now();
  }
  broadcastCallStatus(
    { providerCallId: callSid, status, rawStatus, provider },
    rec?.workspaceId,
    rec?.ownerUserId,
  );
  const browserSession = browserLiveSessions.get(callSid);
  if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
    browserSession.ws.send(
      JSON.stringify({
        type: 'call_ended',
        status,
        rawStatus,
        message,
      }),
    );
  }
}

function schedulePendingDelivery(providerCallId: string, baseUrl: string) {
  if (!providerCallId || !baseUrl) return;
  const laml = getLamlCallConfig(providerCallId);
  if (!laml) return;

  const rec = liveCallStore.get(providerCallId);
  if (!rec || rec.declined || rec.status === 'completed' || rec.status === 'failed') return;
  if (!rec.pendingDtmfDigits && rec.pendingClipIds.length === 0) return;

  rec.retryBaseUrl = baseUrl;
  if (rec.retryTimer) return;
  rec.retryCount = rec.retryCount || 0;

  const tick = async () => {
    const current = liveCallStore.get(providerCallId);
    if (!current) return;
    current.retryTimer = null;
    if (current.declined || current.status === 'completed' || current.status === 'failed') {
      clearPendingRetry(current);
      return;
    }
    const effectiveBaseUrl = current.retryBaseUrl || baseUrl;
    const hasDtmf = Boolean(current.pendingDtmfDigits);
    const hasClip = current.pendingClipIds.length > 0;
    if (!hasDtmf && !hasClip) {
      clearPendingRetry(current);
      return;
    }

    current.retryCount = (current.retryCount || 0) + 1;
    let deliveredSomething = false;
    let lastHttpStatus = 0;
    let lastRetryErrCode: number | undefined;
    let lastRetryErrMsg: string | undefined;

    try {
      if (current.pendingDtmfDigits) {
        const digitsToFlush = current.pendingDtmfDigits;
        const dtmfUrl = `${effectiveBaseUrl}/api/twilio/dtmf?digits=${encodeURIComponent(digitsToFlush)}${laml.provider === 'signalwire' ? '&carrier=signalwire' : ''}`;
        const r = await fetch(
          `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
          {
            method: 'POST',
            headers: {
              Authorization: laml.authHeader,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({ Url: dtmfUrl, Method: 'POST' }),
          },
        );
        lastHttpStatus = r.status;
        if (r.ok) {
          if (current.pendingDtmfDigits === digitsToFlush) {
            current.pendingDtmfDigits = '';
          } else if (current.pendingDtmfDigits.startsWith(digitsToFlush)) {
            current.pendingDtmfDigits = current.pendingDtmfDigits.slice(digitsToFlush.length);
          }
          current.notFoundRetryCount = 0;
          current.twimlStarted = true;
          current.updatedAt = Date.now();
          deliveredSomething = true;
          const bs = browserLiveSessions.get(providerCallId);
          if (bs && !bs.closed && bs.ws.readyState === bs.ws.OPEN) {
            bs.ws.send(JSON.stringify({ type: 'dtmf_sent', digits: digitsToFlush, queued: false }));
          }
          notifyTwilioLinked(providerCallId);
          notifyEngineNotice(providerCallId, '');
        } else {
          const retryErr = parseTwilioApiError(await r.text().catch(() => ''));
          lastRetryErrCode = retryErr.code;
          lastRetryErrMsg = retryErr.message;
        }
      } else if (current.pendingClipIds.length > 0) {
        const activeStream = twilioLiveStreams.get(providerCallId);
        if (
          activeStream &&
          activeStream.bidirectional &&
          activeStream.streamSid &&
          activeStream.ws.readyState === activeStream.ws.OPEN
        ) {
          while (current.pendingClipIds.length > 0) {
            const next = shiftPendingClip(current);
            if (!next) break;
            const clip = clipStore.get(next.clipId);
            if (clip) {
              const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
              activeStream.pacer.enqueue(mulaw);
              activeStream.pacer.flushTail();
            }
          }
          current.notFoundRetryCount = 0;
          current.twimlStarted = true;
          current.updatedAt = Date.now();
          deliveredSomething = true;
          notifyTwilioLinked(providerCallId);
          notifyEngineNotice(providerCallId, '');
        } else {
          const batchRefs: PendingClipRef[] = [];
          for (const id of current.pendingClipIds.slice(0, 5)) {
            batchRefs.push({
              clipId: id,
              metaToken: current.pendingClipTokens?.[id],
            });
          }
          const firstRef = batchRefs[0];
          const extraParam = batchRefs
            .slice(1)
            .map((ref) => `${ref.clipId}:${ref.metaToken || ''}`)
            .join(',');
          const twimlParams = new URLSearchParams();
          if (firstRef.metaToken) twimlParams.set('t', firstRef.metaToken);
          if (extraParam) twimlParams.set('q', extraParam);
          if (laml.provider === 'signalwire') twimlParams.set('carrier', 'signalwire');
          const twimlQs = twimlParams.toString();
          const twimlUrl = `${effectiveBaseUrl}/api/twilio/twiml/${firstRef.clipId}${twimlQs ? `?${twimlQs}` : ''}`;
          const r = await fetch(
            `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
            {
              method: 'POST',
              headers: {
                Authorization: laml.authHeader,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: new URLSearchParams({ Url: twimlUrl, Method: 'POST' }),
            },
          );
          lastHttpStatus = r.status;
          if (r.ok) {
            for (const delivered of batchRefs) {
              const idx = current.pendingClipIds.indexOf(delivered.clipId);
              if (idx >= 0) {
                current.pendingClipIds.splice(idx, 1);
              }
              if (current.pendingClipTokens) {
                delete current.pendingClipTokens[delivered.clipId];
              }
            }
            current.notFoundRetryCount = 0;
            current.twimlStarted = true;
            current.updatedAt = Date.now();
            deliveredSomething = true;
            notifyTwilioLinked(providerCallId);
            notifyEngineNotice(providerCallId, '');
          } else {
            const retryErr = parseTwilioApiError(await r.text().catch(() => ''));
            lastRetryErrCode = retryErr.code;
            lastRetryErrMsg = retryErr.message;
            const streamNow = twilioLiveStreams.get(providerCallId);
            if (
              streamNow &&
              streamNow.bidirectional &&
              streamNow.streamSid &&
              streamNow.ws.readyState === streamNow.ws.OPEN
            ) {
              while (current.pendingClipIds.length > 0) {
                const next = shiftPendingClip(current);
                if (!next) break;
                const clip = clipStore.get(next.clipId);
                if (clip) {
                  const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
                  streamNow.pacer.enqueue(mulaw);
                  streamNow.pacer.flushTail();
                }
              }
              current.notFoundRetryCount = 0;
              deliveredSomething = true;
              notifyTwilioLinked(providerCallId);
              notifyEngineNotice(providerCallId, '');
            }
          }
        }
      }

      if (!deliveredSomething) {
        const state = await fetchTwilioCallState(laml, providerCallId, false).catch(() => null);
        if (state && (!state.found || state.mappedStatus === 'completed' || state.mappedStatus === 'failed')) {
          const terminalStatus = state.mappedStatus === 'failed' ? 'failed' : 'completed';
          const msg =
            !state.found || state.rawStatus === 'not-found'
              ? `The phone call has already ended on ${laml.label}.`
              : `Call ended on ${laml.label} (${state.rawStatus}${state.durationSec ? ` after ${state.durationSec}s` : ''}).`;
          notifyBrowserCallEnded(providerCallId, terminalStatus, state.rawStatus, msg, laml.provider);
          return;
        }
        const isNotFound = lastHttpStatus === 404 || lastRetryErrCode === 20404;
        if (isNotFound) {
          current.notFoundRetryCount = (current.notFoundRetryCount || 0) + 1;
          if (current.notFoundRetryCount >= 4) {
            clearPendingRetry(current);
            notifyEngineNotice(
              providerCallId,
              `Waiting for ${laml.label} audio stream — press any key on the phone handset if prompted.`,
            );
            return;
          }
          notifyEngineNotice(
            providerCallId,
            `Waiting for ${laml.label} audio link — press any key on the phone handset if prompted.`,
          );
        } else if (lastRetryErrCode && lastRetryErrCode !== 21220) {
          notifyEngineNotice(
            providerCallId,
            `${laml.label} ${lastRetryErrCode}${lastRetryErrMsg ? `: ${lastRetryErrMsg}` : ''} — retrying.`,
          );
        }
      }
    } catch {
      // retry on next tick if attempts remain
    }

    const latest = liveCallStore.get(providerCallId);
    if (!latest) return;
    const stillHasWork = Boolean(latest.pendingDtmfDigits || latest.pendingClipIds.length > 0);
    if (
      stillHasWork &&
      (latest.retryCount || 0) < 90 &&
      !latest.declined &&
      latest.status !== 'completed' &&
      latest.status !== 'failed'
    ) {
      latest.retryTimer = setTimeout(() => {
        void tick();
      }, deliveredSomething ? 4500 : 2000);
    } else {
      clearPendingRetry(latest);
    }
  };

  rec.retryTimer = setTimeout(() => {
    void tick();
  }, 2000);
}

async function pushAudioToLiveCall(params: {
  providerCallId: string;
  clipId: string;
  audioUrl: string;
  baseUrl: string;
  metaToken?: string;
}): Promise<void> {
  const { providerCallId, clipId, audioUrl, baseUrl, metaToken } = params;
  if (!providerCallId || providerCallId === 'local') return;

  // Prefer active bidirectional Media Stream when connected (no <Play> interruption!)
  const sendViaActiveStream = (stream: TwilioLiveStream | undefined): boolean => {
    if (
      stream &&
      stream.bidirectional &&
      stream.streamSid &&
      stream.ws.readyState === stream.ws.OPEN
    ) {
      const clip = clipStore.get(clipId);
      if (clip) {
        const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
        stream.pacer.enqueue(mulaw);
        stream.pacer.flushTail();
        markOutboundEchoGuard(providerCallId, 220);
        return true;
      }
    }
    return false;
  };

  if (sendViaActiveStream(twilioLiveStreams.get(providerCallId))) {
    return;
  }

  const liveRec = liveCallStore.get(providerCallId);
  const laml = getLamlCallConfig(providerCallId);

  // If <Connect><Stream> TwiML has started and WS is mid-handshake, wait briefly before firing a destructive redirect
  if (laml && liveRec?.twimlStarted) {
    for (const waitMs of [150, 200, 250]) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      if (sendViaActiveStream(twilioLiveStreams.get(providerCallId))) {
        return;
      }
    }
  }

  if (laml) {
    if (liveRec) {
      if (liveRec.status === 'completed' || liveRec.status === 'failed') {
        throw new Error(`Call already ended (${liveRec.status}).`);
      }
      liveRec.updatedAt = Date.now();
    } else {
      pruneLiveCalls();
      liveCallStore.set(providerCallId, {
        status: 'active',
        provider: laml.provider,
        direction: 'outbound',
        fromPhone: laml.fromNumber,
        toPhone: '',
        pendingClipIds: [],
        updatedAt: Date.now(),
      });
    }
    const targetParams = new URLSearchParams();
    if (metaToken) targetParams.set('t', metaToken);
    if (laml.provider === 'signalwire') targetParams.set('carrier', 'signalwire');
    const targetQs = targetParams.toString();
    const twimlTargetUrl = `${baseUrl}/api/twilio/twiml/${clipId}${targetQs ? `?${targetQs}` : ''}`;

    const sendLamlUpdate = () =>
      fetch(
        `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
        {
          method: 'POST',
          headers: {
            Authorization: laml.authHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            Url: twimlTargetUrl,
            Method: 'POST',
          }),
        },
      );

    let lamlResp = await sendLamlUpdate();
    if (!lamlResp.ok) {
      const errText = await lamlResp.text();
      const parsedErr = parseTwilioApiError(errText);
      if (lamlResp.status === 404 || lamlResp.status === 400) {
        let state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => ({
          found: false,
          mappedStatus: 'completed' as const,
          rawStatus: 'not-found',
          durationSec: 0,
          notificationSummary: '',
        }));
        if (state.found && state.mappedStatus === 'ringing') {
          const rec = liveCallStore.get(providerCallId);
          if (rec) {
            queuePendingClip(rec, clipId, metaToken);
            schedulePendingDelivery(providerCallId, baseUrl);
          }
          return;
        }
        let latestParsedErr = parsedErr;
        for (const delayMs of [600, 1200]) {
          if (!state.found || state.mappedStatus !== 'active') break;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          lamlResp = await sendLamlUpdate();
          if (lamlResp.ok) {
            const rec = liveCallStore.get(providerCallId);
            if (rec) {
              rec.twimlStarted = true;
              rec.updatedAt = Date.now();
            }
            notifyTwilioLinked(providerCallId);
            notifyEngineNotice(providerCallId, '');
            return;
          }
          latestParsedErr = parseTwilioApiError(await lamlResp.text().catch(() => ''));
          state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => state);
        }
        if (state.found && state.mappedStatus === 'active') {
          const streamNow = twilioLiveStreams.get(providerCallId);
          if (
            streamNow &&
            streamNow.bidirectional &&
            streamNow.streamSid &&
            streamNow.ws.readyState === streamNow.ws.OPEN
          ) {
            const clip = clipStore.get(clipId);
            if (clip) {
              const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
              streamNow.pacer.enqueue(mulaw);
              streamNow.pacer.flushTail();
            }
            notifyTwilioLinked(providerCallId);
            notifyEngineNotice(providerCallId, '');
            return;
          }
          const rec = liveCallStore.get(providerCallId);
          if (rec) {
            queuePendingClip(rec, clipId, metaToken);
            schedulePendingDelivery(providerCallId, baseUrl);
          }
          const isNotFound = latestParsedErr.code === 20404;
          const hasSpecificError = Boolean(
            latestParsedErr.code && latestParsedErr.code !== 21220 && !isNotFound,
          );
          notifyEngineNotice(
            providerCallId,
            state.notificationSummary
              ? `${laml.label} notice (${state.notificationSummary}) — speech queued and retrying.`
              : hasSpecificError
                ? `${laml.label} ${latestParsedErr.code}${latestParsedErr.message ? `: ${latestParsedErr.message}` : ''} — speech queued and retrying.`
                : `Speech queued — waiting a moment for ${laml.label} voice stream to link.`,
          );
          return;
        }
        const terminalStatus = state.mappedStatus === 'failed' ? 'failed' : 'completed';
        const baseMsg =
          !state.found || state.rawStatus === 'not-found'
            ? `The phone call has already ended on ${laml.label}.`
            : `Call ended on ${laml.label} (${state.rawStatus}${state.durationSec ? ` after ${state.durationSec}s` : ''}).`;
        const friendlyMsg = state.notificationSummary
          ? `${baseMsg} (${state.notificationSummary})`
          : baseMsg;
        notifyBrowserCallEnded(providerCallId, terminalStatus, state.rawStatus, friendlyMsg, laml.provider);
        throw new Error(friendlyMsg);
      }
      throw new Error(`${laml.label} live playback failed (${lamlResp.status}): ${errText}`);
    }
    const recOk = liveCallStore.get(providerCallId);
    if (recOk) {
      recOk.twimlStarted = true;
      recOk.updatedAt = Date.now();
    }
    notifyTwilioLinked(providerCallId);
    notifyEngineNotice(providerCallId, '');
    return;
  }

  if ((liveRec?.provider === 'telnyx' || (!liveRec && !laml)) && process.env.TELNYX_API_KEY) {
    const playResp = await fetch(
      `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/playback_start`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ audio_url: audioUrl, stop: 'current' }),
      },
    );
    if (!playResp.ok) {
      const errText = await playResp.text();
      if (playResp.status === 404 || playResp.status === 422) {
        notifyBrowserCallEnded(
          providerCallId,
          'completed',
          'carrier-ended',
          'The phone call has already ended on Telnyx.',
          'telnyx',
        );
      }
      throw new Error(`Telnyx live playback failed: ${errText}`);
    }
  }
}

function sanitizeDtmfDigits(raw: string): string {
  return raw.replace(/[^0-9A-Da-d*#wW]/g, '').slice(0, 32);
}

async function sendDtmfToLiveCall(params: {
  providerCallId: string;
  digits: string;
  baseUrl: string;
}): Promise<{ digits: string; queued?: boolean; notice?: string }> {
  const { providerCallId, digits, baseUrl } = params;
  const cleanDigits = sanitizeDtmfDigits(digits);
  if (!cleanDigits) {
    return { digits: '', queued: false, notice: 'Tap 0-9, *, or # on the keypad.' };
  }
  if (!providerCallId || providerCallId === 'local') {
    return { digits: cleanDigits };
  }

  const liveRec = liveCallStore.get(providerCallId);
  const laml = getLamlCallConfig(providerCallId);

  if (laml) {
    const dtmfUrl = `${baseUrl}/api/twilio/dtmf?digits=${encodeURIComponent(cleanDigits)}${laml.provider === 'signalwire' ? '&carrier=signalwire' : ''}`;

    const sendDtmfUpdate = () =>
      fetch(
        `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
        {
          method: 'POST',
          headers: {
            Authorization: laml.authHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            Url: dtmfUrl,
            Method: 'POST',
          }),
        },
      );

    let resp = await sendDtmfUpdate();
    if (!resp.ok) {
      const errText = await resp.text();
      if (resp.status === 404 || resp.status === 400) {
        let state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => ({
          found: false,
          mappedStatus: 'completed' as const,
          rawStatus: 'not-found',
          durationSec: 0,
          notificationSummary: '',
        }));
        if (state.found && state.mappedStatus === 'active') {
          await new Promise((resolve) => setTimeout(resolve, 350));
          resp = await sendDtmfUpdate();
          if (resp.ok) {
            notifyTwilioLinked(providerCallId);
            notifyEngineNotice(providerCallId, '');
            return { digits: cleanDigits };
          }
          state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => state);
        }
        if (state.found && (state.mappedStatus === 'active' || state.mappedStatus === 'ringing')) {
          let rec = liveCallStore.get(providerCallId);
          if (!rec) {
            pruneLiveCalls();
            rec = {
              status: state.mappedStatus,
              provider: laml.provider,
              direction: 'outbound',
              fromPhone: laml.fromNumber,
              toPhone: '',
              pendingClipIds: [],
              updatedAt: Date.now(),
            };
            liveCallStore.set(providerCallId, rec);
          }
          queuePendingDtmf(rec, cleanDigits);
          schedulePendingDelivery(providerCallId, baseUrl);
          return {
            digits: cleanDigits,
            queued: true,
            notice: state.notificationSummary
              ? `${laml.label} notice (${state.notificationSummary}) — keypad press queued and retrying.`
              : `Keypad press queued — waiting for ${laml.label} voice stream to link.`,
          };
        }
        const terminalStatus = state.mappedStatus === 'failed' ? 'failed' : 'completed';
        const msg =
          !state.found || state.rawStatus === 'not-found'
            ? `The phone call has already ended on ${laml.label}.`
            : `Call ended on ${laml.label} (${state.rawStatus}).`;
        notifyBrowserCallEnded(providerCallId, terminalStatus, state.rawStatus, msg, laml.provider);
        throw new Error(msg);
      }
      throw new Error(`Could not send keypad tone (${resp.status}): ${errText}`);
    }
    notifyTwilioLinked(providerCallId);
    notifyEngineNotice(providerCallId, '');
    return { digits: cleanDigits };
  }

  if ((liveRec?.provider === 'telnyx' || (!liveRec && !laml)) && process.env.TELNYX_API_KEY) {
    const resp = await fetch(
      `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/send_dtmf`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ digits: cleanDigits }),
      },
    );
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Telnyx keypad error: ${errText}`);
    }
    return { digits: cleanDigits };
  }

  return { digits: cleanDigits };
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.set('trust proxy', 1);

  // 0. Strip Server, X-Powered-By, and technology-revealing X-* headers on every response.
  app.use(stripFingerprintingHeaders);
  // 1. Strictly enforce allowed hostnames before any route or asset handler.
  // Any disallowed host (including relaytone.onrender.com) immediately returns HTTP 404.
  app.use(enforceAllowedHostname);
  // 2. Block direct access to dotfiles, Vite /@fs/, server source code, configs, SQL, and source maps.
  app.use(blockSensitivePaths);
  // 3. Reject unsafe HTTP verbs (TRACE/TRACK/CONNECT).
  app.use(rejectDisallowedMethods);
  // 4. Apply strict CSP and defense-in-depth browser security headers.
  app.use(applySecurityHeaders);
  // 4. Rate limiting to mitigate brute-force, scraping, and abusive traffic bursts.
  app.use(
    '/api',
    createRateLimiter({
      windowMs: 60_000,
      maxRequests: 240,
      skip: (req) =>
        req.path === '/health' ||
        req.path === '/events' ||
        req.path.startsWith('/webhooks/') ||
        req.path.startsWith('/twilio/') ||
        req.path.startsWith('/telnyx/'),
    }),
  );
  app.use(
    '/api/auth',
    createRateLimiter({
      windowMs: 60_000,
      maxRequests: 40,
    }),
  );
  app.use(
    ['/api/calls', '/api/sms', '/api/voice', '/api/numbers/buy'],
    createRateLimiter({
      windowMs: 60_000,
      maxRequests: 60,
    }),
  );
  // 5. CSRF defense on state-changing browser API requests.
  app.use(enforceSameOriginOnMutations);

  const captureRawBody = (req: Request, _res: Response, buf: Buffer) => {
    (req as AuthedWorkspaceRequest).rawBody = buf.toString('utf8');
  };
  app.use(express.json({ limit: '14mb', strict: true, verify: captureRawBody }));
  app.use(express.urlencoded({ extended: false, limit: '2mb', verify: captureRawBody }));
  // 6. Strip prototype-pollution keys (__proto__, constructor, prototype) from request inputs.
  app.use(sanitizeRequestInputs);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const demoRequestLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 8,
  });
  const demoRequestsFallbackStore: Array<{
    id: string;
    name: string;
    email: string;
    business: string;
    createdAt: string;
  }> = [];

  app.post('/api/public/demo-request', demoRequestLimiter, async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    const cleanText = (value: unknown, maxLen: number) =>
      typeof value === 'string'
        ? value.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen)
        : '';

    const name = cleanText(body.name, 100);
    const email = cleanText(body.email, 160).toLowerCase();
    const business = cleanText(body.business, 120);

    if (name.length < 2) {
      res.status(400).json({ error: 'Please enter your full name.' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      res.status(400).json({ error: 'Please enter a valid business email address.' });
      return;
    }
    if (business.length < 2) {
      res.status(400).json({ error: 'Please enter your business name.' });
      return;
    }

    const requestId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    let storedInDatabase = false;

    if (isSupabaseServerConfigured()) {
      try {
        const admin = getSupabaseAdmin();
        const { error } = await admin.from('demo_requests').insert({
          id: requestId,
          name,
          email,
          business,
          source: 'homepage',
          created_at: createdAt,
        });
        if (!error) {
          storedInDatabase = true;
        }
      } catch {
        // Table may not be migrated yet; fall back cleanly to bounded server buffer.
      }
    }

    if (!storedInDatabase) {
      demoRequestsFallbackStore.push({ id: requestId, name, email, business, createdAt });
      if (demoRequestsFallbackStore.length > 500) {
        demoRequestsFallbackStore.shift();
      }
    }

    res.status(201).json({
      ok: true,
      id: requestId,
      persisted: storedInDatabase ? 'database' : 'server',
      message: `Thanks, ${name}. Your demo request for ${business} has been received — our team will follow up at ${email}.`,
    });
  });

  const demoVoiceLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    maxRequests: 45,
  });

  const HOMEPAGE_DEMO_LINES: Record<string, { text: string; model: string; speaker: 'agent' | 'caller' }> = {
    'voice-0': {
      speaker: 'caller',
      model: 'aura-2-apollo-en',
      text: 'Hi, do you ship to Kenya?',
    },
    'voice-1': {
      speaker: 'agent',
      model: 'aura-2-thalia-en',
      text: 'Yes, we do. Which city should I check for you?',
    },
    'voice-2': {
      speaker: 'caller',
      model: 'aura-2-apollo-en',
      text: 'Nairobi. Can someone confirm the price?',
    },
    'voice-3': {
      speaker: 'agent',
      model: 'aura-2-thalia-en',
      text: "Of course. I'll pass you to a teammate now.",
    },
    'calls-0': {
      speaker: 'agent',
      model: 'aura-2-thalia-en',
      text: 'Hi Elena, this is Relaytone confirming your 2:30 PM consultation tomorrow. Let me know if you need to adjust the time.',
    },
    'calls-1': {
      speaker: 'caller',
      model: 'aura-2-apollo-en',
      text: 'Thanks so much, 2:30 PM still works perfectly on my end.',
    },
    'ask-hours': {
      speaker: 'agent',
      model: 'aura-2-thalia-en',
      text: 'We are open Monday through Saturday from 8:00 AM to 6:00 PM local time, and our AI receptionist answers calls 24/7.',
    },
    'ask-shipping': {
      speaker: 'agent',
      model: 'aura-2-thalia-en',
      text: 'Yes, we ship internationally with tracked express delivery in 3 to 5 business days. I can text you the live shipping rate right now.',
    },
    'ask-pricing': {
      speaker: 'agent',
      model: 'aura-2-thalia-en',
      text: 'Pay-as-you-go starts at 4 cents per minute with no monthly lock-in, or bundles start at 29 dollars a month.',
    },
    'ask-book': {
      speaker: 'agent',
      model: 'aura-2-thalia-en',
      text: 'I have openings tomorrow at 10:30 AM and 2:30 PM. Let me know which slot works best and I will send a confirmation text.',
    },
    'ask-default': {
      speaker: 'agent',
      model: 'aura-2-thalia-en',
      text: 'Thanks for asking. I can answer questions, book appointments, or pass your call straight to a teammate anytime.',
    },
  };

  const demoVoiceAudioCache = new Map<string, { audioBase64: string; mimeType: string; model: string }>();

  app.post('/api/public/demo-voice', demoVoiceLimiter, async (req, res) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const lineId = typeof body.lineId === 'string' ? body.lineId.trim() : '';
      const entry = HOMEPAGE_DEMO_LINES[lineId];
      if (!entry) {
        res.status(400).json({ error: 'Unknown demo line identifier.' });
        return;
      }
      const cached = demoVoiceAudioCache.get(lineId);
      if (cached) {
        res.json({
          ok: true,
          lineId,
          speaker: entry.speaker,
          provider: 'deepgram-aura',
          model: cached.model,
          mimeType: cached.mimeType,
          audioBase64: cached.audioBase64,
          cached: true,
        });
        return;
      }
      if (!getDeepgramApiKey()) {
        res.json({
          ok: false,
          fallback: true,
          lineId,
          speaker: entry.speaker,
          provider: 'deepgram-aura',
        });
        return;
      }
      const synth = await synthesizeDeepgramAuraMp3({
        text: entry.text,
        voiceId: entry.model,
      });
      const audioBase64 = synth.buffer.toString('base64');
      if (demoVoiceAudioCache.size < 20) {
        demoVoiceAudioCache.set(lineId, {
          audioBase64,
          mimeType: synth.mimeType,
          model: synth.model,
        });
      }
      res.json({
        ok: true,
        lineId,
        speaker: entry.speaker,
        provider: 'deepgram-aura',
        model: synth.model,
        mimeType: synth.mimeType,
        audioBase64,
        cached: false,
      });
    } catch (err) {
      console.warn('Public demo voice synthesis failed:', err instanceof Error ? err.message : err);
      res.json({ ok: false, fallback: true });
    }
  });

  app.post(
    '/api/agents/respond',
    requireAuth,
    requireWorkspaceAccess(),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const mode =
          body.mode === 'greeting'
            ? 'greeting'
            : body.mode === 'audition'
              ? 'audition'
              : 'reply';
        const agent = sanitizeAgentRuntimeConfig(body.agentConfig);
        if (!agent) {
          res.status(400).json({ error: 'Valid agent configuration is required.' });
          return;
        }
        const callerText =
          typeof body.callerText === 'string'
            ? body.callerText.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 600)
            : '';
        const rawHistory = Array.isArray(body.history) ? body.history.slice(-8) : [];
        const history: Array<{ from: 'agent' | 'caller'; text: string }> = rawHistory
          .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const rec = item as Record<string, unknown>;
            const from: 'agent' | 'caller' = rec.from === 'caller' ? 'caller' : 'agent';
            const text = typeof rec.text === 'string' ? rec.text.trim().slice(0, 300) : '';
            return text ? { from, text } : null;
          })
          .filter((x): x is { from: 'agent' | 'caller'; text: string } => Boolean(x));

        let replyText = agent.greeting;
        if (mode === 'audition') {
          const voiceLabel = agent.auraVoiceModel.replace(/^aura-2-/, '').replace(/-en$/, '');
          const prettyVoice = voiceLabel.charAt(0).toUpperCase() + voiceLabel.slice(1);
          replyText = `Hi, this is ${prettyVoice} on Relaytone Studio. I am ready to handle live customer calls for ${agent.name}.`;
        } else if (mode === 'reply') {
          if (!callerText) {
            res.status(400).json({ error: 'Enter a caller message to test your agent.' });
            return;
          }
          replyText = await generateVoiceAgentReply({
            agent,
            callerText,
            history,
          });
        }

        let audioBase64 = '';
        let mimeType = '';
        let activeProvider = 'deepgram-aura';
        let voiceModel = agent.auraVoiceModel;

        if (agent.voiceEngine === 'cloned-voice' && agent.voiceProvider && agent.voiceId) {
          try {
            const clip = await synthesizeVoiceClip({
              text: replyText,
              voiceProvider: agent.voiceProvider,
              voiceId: agent.voiceId,
              baseVoiceName: agent.baseVoiceName,
            });
            audioBase64 = clip.buffer.toString('base64');
            mimeType = clip.mimeType;
            activeProvider = clip.provider;
            voiceModel = agent.voiceId;
          } catch {
            // Fall back to Deepgram Aura-2 below if cloned voice isn't ready
          }
        }

        if (!audioBase64 && getDeepgramApiKey()) {
          try {
            const synth = await synthesizeDeepgramAuraMp3({
              text: replyText,
              voiceId: agent.auraVoiceModel,
              baseVoiceName: agent.baseVoiceName,
            });
            audioBase64 = synth.buffer.toString('base64');
            mimeType = synth.mimeType;
            activeProvider = 'deepgram-aura';
            voiceModel = synth.model;
          } catch {
            // Fall through to Gemini TTS below
          }
        }

        if (!audioBase64 && process.env.GEMINI_API_KEY) {
          try {
            const clip = await synthesizeVoiceClip({
              text: replyText,
              voiceProvider: 'gemini-voice-design',
              baseVoiceName: agent.baseVoiceName,
            });
            audioBase64 = clip.buffer.toString('base64');
            mimeType = clip.mimeType;
            activeProvider = clip.provider;
            voiceModel = agent.baseVoiceName || agent.auraVoiceModel;
          } catch {
            // Leave empty if all providers fail
          }
        }

        res.json({
          ok: true,
          reply: replyText,
          audioBase64,
          mimeType,
          provider: activeProvider,
          voiceModel,
          sttProvider: agent.sttProvider,
        });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not generate agent voice preview.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  // Import structured FAQ/Knowledge items from a public website URL or uploaded text/PDF file
  app.post(
    '/api/agents/import-knowledge',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const body = (req.body || {}) as {
          mode?: 'url' | 'file';
          url?: string;
          fileName?: string;
          mimeType?: string;
          base64Data?: string;
          textContent?: string;
        };

        const mode = body.mode === 'file' ? 'file' : 'url';
        let sourceKind: 'url' | 'file' = mode;
        let sourceLabel = '';
        let plainText = '';
        let pdfBase64 = '';

        if (mode === 'url') {
          const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
          if (!rawUrl || rawUrl.length > 500) {
            res.status(400).json({ error: 'Enter a valid public website URL.' });
            return;
          }
          const fetched = await fetchPublicWebsiteTextForKnowledge(rawUrl);
          sourceLabel = new URL(fetched.finalUrl).hostname.replace(/^www\./, '');
          plainText = fetched.text;
        } else {
          const fileName =
            typeof body.fileName === 'string' && body.fileName.trim()
              ? body.fileName.trim().slice(0, 120)
              : 'Uploaded document';
          sourceLabel = fileName;
          const mime = typeof body.mimeType === 'string' ? body.mimeType.toLowerCase().trim() : '';
          if (mime === 'application/pdf' && typeof body.base64Data === 'string' && body.base64Data.trim()) {
            const rawB64 = body.base64Data.replace(/^data:[^;]+;base64,/, '').trim();
            if (rawB64.length > 5_600_000) {
              res.status(400).json({ error: 'PDF must be under 4 MB.' });
              return;
            }
            pdfBase64 = rawB64;
          } else {
            const rawText = typeof body.textContent === 'string' ? body.textContent.trim() : '';
            if (rawText.length < 20) {
              res.status(400).json({ error: 'File does not contain enough readable text to import.' });
              return;
            }
            plainText = rawText.slice(0, 12000);
          }
        }

        const extractPrompt = [
          `Extract 3 to 5 concise, factual knowledge items from this ${mode === 'url' ? 'business webpage' : 'uploaded document'} (${sourceLabel}) so a live phone voice agent can answer caller questions accurately.`,
          'Focus on hours, services, pricing, policies, booking instructions, location, or key FAQs.',
          'Each item must have a short "label" (2 to 5 words) and a clear spoken-friendly "detail" (1 to 2 sentences, max 240 characters, no markdown).',
          'Return strictly valid JSON: {"items":[{"label":"...","detail":"..."}]}',
        ].join('\n');

        let extracted: Array<{ label: string; detail: string }> = [];

        if (process.env.GEMINI_API_KEY) {
          const schema = {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    detail: { type: 'string' },
                  },
                  required: ['label', 'detail'],
                },
              },
            },
            required: ['items'],
          };

          for (const modelName of ['gemini-3.5-flash-lite', 'gemini-helium'] as const) {
            try {
              const inputPayload: unknown = pdfBase64
                ? [
                    { type: 'text', text: extractPrompt },
                    { type: 'document', data: pdfBase64, mime_type: 'application/pdf' },
                  ]
                : `${extractPrompt}\n\nSOURCE CONTENT:\n${plainText}`;

              const interaction = await Promise.race([
                ai.interactions.create({
                  model: modelName,
                  input: inputPayload as Parameters<typeof ai.interactions.create>[0]['input'],
                  response_format: {
                    type: 'text',
                    mime_type: 'application/json',
                    schema,
                  } as unknown as Record<string, unknown>,
                  generation_config: { thinking_level: 'minimal', max_output_tokens: 800 },
                  store: false,
                }),
                new Promise<never>((_, reject) =>
                  setTimeout(() => reject(new Error('Knowledge extraction timeout')), 12000),
                ),
              ]);

              const rawOut = (interaction.output_text || '').trim();
              const parsedJson = JSON.parse(rawOut) as {
                items?: Array<{ label?: string; detail?: string }>;
              };
              if (Array.isArray(parsedJson.items) && parsedJson.items.length > 0) {
                extracted = parsedJson.items
                  .slice(0, 5)
                  .map((it) => ({
                    label: String(it.label || '').replace(/\s+/g, ' ').trim().slice(0, 80),
                    detail: String(it.detail || '').replace(/[*_`#]/g, '').replace(/\s+/g, ' ').trim().slice(0, 320),
                  }))
                  .filter((it) => it.label && it.detail);
                if (extracted.length > 0) break;
              }
            } catch {
              // try fallback model
            }
          }
        }

        if (extracted.length === 0 && plainText) {
          const paragraphs = plainText
            .split(/\n+/)
            .map((p) => p.replace(/\s+/g, ' ').trim())
            .filter((p) => p.length >= 30);
          extracted = paragraphs.slice(0, 3).map((p, idx) => ({
            label: `${sourceLabel} note ${idx + 1}`.slice(0, 80),
            detail: p.slice(0, 280),
          }));
        }

        if (extracted.length === 0) {
          res.status(422).json({ error: 'Could not extract structured FAQ items from that source. Try pasting plain text or a clearer page.' });
          return;
        }

        const nowIso = new Date().toISOString();
        const items = extracted.map((it, idx) => ({
          id: `kb-imp-${Date.now()}-${idx}`,
          label: it.label,
          kind: sourceKind,
          detail: it.detail,
          addedAt: nowIso,
        }));

        res.json({ ok: true, sourceLabel, items });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not import knowledge from that source.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  // Post-call structured summary & lead extraction for Voice Agents
  app.post(
    '/api/agents/summarize-call',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const body = (req.body || {}) as {
          agentId?: string;
          agentName?: string;
          callerPhone?: string;
          durationSec?: number;
          transferredToHuman?: boolean;
          piiRedactionEnabled?: boolean;
          transcript?: Array<{ speaker?: string; from?: string; text?: string }>;
        };
        const agentId = typeof body.agentId === 'string' ? body.agentId.trim().slice(0, 80) : '';
        const agentName =
          typeof body.agentName === 'string' && body.agentName.trim()
            ? body.agentName.trim().slice(0, 80)
            : 'Voice Agent';
        const callerPhoneFallback =
          typeof body.callerPhone === 'string' ? body.callerPhone.trim().slice(0, 40) : '';
        const piiEnabled = body.piiRedactionEnabled !== false;
        const rawTranscript = Array.isArray(body.transcript) ? body.transcript.slice(-40) : [];
        let anyPiiRedacted = false;
        const structuredTranscript: Array<{ speaker: string; text: string }> = [];
        const lines = rawTranscript
          .map((turn) => {
            if (!turn || typeof turn !== 'object') return '';
            const who = String(turn.speaker || (turn.from === 'caller' ? 'Caller' : agentName)).slice(0, 60);
            const rawText = typeof turn.text === 'string' ? turn.text.replace(/\s+/g, ' ').trim().slice(0, 360) : '';
            if (!rawText) return '';
            const processed = piiEnabled ? redactSensitivePii(rawText) : { text: rawText, redacted: false };
            if (processed.redacted) anyPiiRedacted = true;
            structuredTranscript.push({ speaker: who, text: processed.text });
            return `${who}: ${processed.text}`;
          })
          .filter(Boolean);

        if (lines.length === 0) {
          res.status(400).json({ error: 'No conversation transcript to summarize yet.' });
          return;
        }

        const transcriptText = lines.join('\n').slice(0, 6000);

        let result = {
          callerName: '',
          callerPhone: callerPhoneFallback,
          reason: 'General call inquiry',
          bookedTime: '',
          sentiment: 'neutral' as 'positive' | 'neutral' | 'urgent',
          summary: lines.slice(-2).join(' ').slice(0, 260),
        };

        if (process.env.GEMINI_API_KEY) {
          const schema = {
            type: 'object',
            properties: {
              callerName: { type: 'string' },
              callerPhone: { type: 'string' },
              reason: { type: 'string' },
              bookedTime: { type: 'string' },
              sentiment: { type: 'string', enum: ['positive', 'neutral', 'urgent'] },
              summary: { type: 'string' },
            },
            required: ['callerName', 'callerPhone', 'reason', 'bookedTime', 'sentiment', 'summary'],
          };

          const prompt = [
            `Analyze this phone call transcript handled by AI voice agent "${agentName}" and extract structured CRM lead details.`,
            'Rules:',
            '- callerName: full or first name mentioned by the caller, or empty string "" if not mentioned.',
            `- callerPhone: phone number mentioned or "${callerPhoneFallback}", or empty string "" if unknown.`,
            '- reason: short 3 to 8 word reason for the call.',
            '- bookedTime: any date/time requested or confirmed, or empty string "" if none.',
            '- sentiment: "positive", "neutral", or "urgent" (use "urgent" for fraud, unauthorized debit, angry escalation, or emergency).',
            '- summary: 1 to 2 crisp plain-English sentences summarizing the call and next step. Never repeat card numbers, PINs, or BVN/SSN.',
            '',
            'TRANSCRIPT:',
            transcriptText,
          ].join('\n');

          for (const modelName of ['gemini-3.5-flash-lite', 'gemini-helium'] as const) {
            try {
              const interaction = await Promise.race([
                ai.interactions.create({
                  model: modelName,
                  input: prompt,
                  response_format: {
                    type: 'text',
                    mime_type: 'application/json',
                    schema,
                  } as unknown as Record<string, unknown>,
                  generation_config: { thinking_level: 'minimal', max_output_tokens: 400 },
                  store: false,
                }),
                new Promise<never>((_, reject) =>
                  setTimeout(() => reject(new Error('Summary timeout')), 8000),
                ),
              ]);
              const parsed = JSON.parse((interaction.output_text || '').trim()) as Record<string, unknown>;
              const sentRaw = String(parsed.sentiment || 'neutral').toLowerCase();
              const cleanSummary = piiEnabled
                ? redactSensitivePii(String(parsed.summary || '').trim().slice(0, 420))
                : { text: String(parsed.summary || '').trim().slice(0, 420), redacted: false };
              if (cleanSummary.redacted) anyPiiRedacted = true;
              result = {
                callerName: String(parsed.callerName || '').trim().slice(0, 100),
                callerPhone: String(parsed.callerPhone || callerPhoneFallback || '').trim().slice(0, 40),
                reason: String(parsed.reason || 'General inquiry').trim().slice(0, 160) || 'General inquiry',
                bookedTime: String(parsed.bookedTime || '').trim().slice(0, 100),
                sentiment: sentRaw === 'positive' || sentRaw === 'urgent' ? sentRaw : 'neutral',
                summary: cleanSummary.text || result.summary,
              };
              break;
            } catch {
              // try next model
            }
          }
        }

        const durationSec =
          typeof body.durationSec === 'number' && Number.isFinite(body.durationSec)
            ? Math.max(0, Math.min(86400, Math.round(body.durationSec)))
            : undefined;

        res.json({
          ok: true,
          summary: {
            id: `sum-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
            agentId,
            createdAt: new Date().toISOString(),
            ...result,
            transcript: structuredTranscript,
            piiRedacted: piiEnabled && anyPiiRedacted,
            ...(durationSec !== undefined ? { durationSec } : {}),
            transferredToHuman: Boolean(body.transferredToHuman),
            webhookDelivered: false,
            followUpSmsSent: false,
            savedToContacts: false,
          },
        });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not summarize call.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  // Test a custom Voice Agent API tool with strict SSRF protection
  app.post(
    '/api/agents/test-tool',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const body = (req.body || {}) as {
          tool?: {
            name?: string;
            description?: string;
            url?: string;
            method?: string;
            authHeaderName?: string;
            authHeaderValue?: string;
          };
          sampleQuery?: string;
        };
        const rawTool = body.tool;
        if (!rawTool || typeof rawTool.url !== 'string' || !rawTool.url.trim()) {
          res.status(400).json({ error: 'Enter a valid https:// endpoint URL to test.' });
          return;
        }
        const sanitizedTool: SanitizedAgentApiTool = {
          id: 'test-tool',
          name: String(rawTool.name || 'api_tool').trim().slice(0, 60) || 'api_tool',
          description: String(rawTool.description || '').trim().slice(0, 220),
          url: rawTool.url.trim().slice(0, 400),
          method: String(rawTool.method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST',
          authHeaderName: typeof rawTool.authHeaderName === 'string' ? rawTool.authHeaderName.trim().slice(0, 64) : undefined,
          authHeaderValue: typeof rawTool.authHeaderValue === 'string' ? rawTool.authHeaderValue.trim().slice(0, 240) : undefined,
          enabled: true,
        };
        const started = Date.now();
        const result = await executeAgentApiTool(sanitizedTool, {
          query: typeof body.sampleQuery === 'string' ? body.sampleQuery.slice(0, 240) : 'test_lookup',
          source: 'relaytone_agent_test',
          workspaceId: req.workspace?.id || '',
        });
        res.json({
          ok: result.ok,
          status: result.status,
          latencyMs: Date.now() - started,
          preview: result.dataText.slice(0, 500),
        });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not reach that API tool endpoint.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  // Deliver HMAC-signed post-call webhook to customer CRM/backend with strict SSRF guard
  app.post(
    '/api/agents/fire-webhook',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const body = (req.body || {}) as {
          webhookUrl?: string;
          webhookSecret?: string;
          event?: string;
          payload?: Record<string, unknown>;
        };
        const rawUrl = typeof body.webhookUrl === 'string' ? body.webhookUrl.trim() : '';
        if (!rawUrl) {
          res.status(400).json({ error: 'Enter a valid public webhook URL.' });
          return;
        }
        const validatedUrl = await validatePublicHttpUrl(rawUrl);
        const envelope = {
          event: typeof body.event === 'string' ? body.event.slice(0, 64) : 'agent.call.completed',
          workspaceId: req.workspace?.id || '',
          timestamp: new Date().toISOString(),
          data: body.payload && typeof body.payload === 'object' ? body.payload : {},
        };
        const jsonBody = JSON.stringify(envelope);
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'User-Agent': 'RelaytoneWebhook/1.0',
        };
        const secret = typeof body.webhookSecret === 'string' ? body.webhookSecret.trim().slice(0, 160) : '';
        if (secret) {
          const sig = crypto.createHmac('sha256', secret).update(jsonBody).digest('hex');
          headers['X-Relaytone-Signature'] = `sha256=${sig}`;
        }
        const resp = await fetch(validatedUrl.toString(), {
          method: 'POST',
          redirect: 'manual',
          headers,
          body: jsonBody,
          signal: AbortSignal.timeout(6000),
        });
        res.json({
          ok: resp.ok,
          status: resp.status,
        });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not deliver post-call webhook.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  // Real Carrier <Dial> Call Transfer — STRICTLY for AI Voice Agent calls
  app.post(
    '/api/agents/transfer-call',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const body = (req.body || {}) as {
          callSid?: string;
          transferPhone?: string;
          targetPhone?: string;
        };
        const callSid = typeof body.callSid === 'string' ? body.callSid.trim() : '';
        const rawTarget =
          typeof body.transferPhone === 'string' && body.transferPhone.trim()
            ? body.transferPhone.trim()
            : typeof body.targetPhone === 'string'
              ? body.targetPhone.trim()
              : '';
        if (!callSid || callSid === 'local') {
          res.status(400).json({ error: 'Live carrier transfer requires an active PSTN AI Agent call.' });
          return;
        }
        const rec = liveCallStore.get(callSid);
        const owns = await verifyUserOwnsCall({
          userId: req.user!.uid,
          workspaceId: req.workspace!.id,
          providerCallId: callSid,
          inMemoryOwnerId: rec?.ownerUserId,
        });
        if (!rec || !owns) {
          res.status(404).json({ error: 'Active call not found for your account.' });
          return;
        }
        const cleanTransfer = toE164Phone(rawTarget, rec.fromPhone || rec.toPhone);
        if (!isValidPhone(cleanTransfer)) {
          res.status(400).json({ error: 'Enter a valid E.164 human transfer phone number (e.g. +14155550199).' });
          return;
        }
        const laml = getLamlCallConfig(callSid);
        if (!laml) {
          res.status(422).json({ error: 'Carrier transfer is not configured for this call provider.' });
          return;
        }

        // Detach the AI agent bridge cleanly before transferring the live leg to a real human phone
        closeLiveCallAgentBridge(callSid);
        rec.pendingTransferPhone = cleanTransfer;
        rec.agentTransferred = true;
        rec.updatedAt = Date.now();

        const baseUrl = getBaseUrl(req);
        const carrierQs = rec.provider === 'signalwire' ? '?carrier=signalwire' : '';
        const transferUrl = `${baseUrl}/api/twilio/agent-transfer/${encodeURIComponent(callSid)}${carrierQs}`;

        const form = new URLSearchParams({
          Url: transferUrl,
          Method: 'POST',
        });
        const resp = await fetch(
          `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(callSid)}.json`,
          {
            method: 'POST',
            headers: {
              Authorization: laml.authHeader,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: form,
          },
        );
        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          res.status(422).json({ error: `Carrier transfer failed (${resp.status}): ${errText.slice(0, 180)}` });
          return;
        }
        broadcastCallStatus(
          {
            providerCallId: callSid,
            status: 'active',
            rawStatus: 'transferred',
            provider: rec.provider,
          },
          rec.workspaceId,
          rec.ownerUserId,
        );
        res.json({ ok: true, transferredTo: cleanTransfer });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not transfer call.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  // Carrier LaML/TwiML endpoint for real AI Agent -> Human Phone transfer
  app.all('/api/twilio/agent-transfer/:callSid', (req, res) => {
    const callSid = req.params.callSid;
    const rec = liveCallStore.get(callSid);
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || rec?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, lamlCarrier, baseUrl);
    if (!sigCheck.ok) {
      res.status(401).type('text/xml').send('<Response><Reject/></Response>');
      return;
    }
    const target = rec?.pendingTransferPhone || '';
    if (!target || !isValidPhone(target)) {
      res
        .status(200)
        .type('text/xml')
        .send(
          '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, no human specialist line is configured right now.</Say><Hangup/></Response>',
        );
      return;
    }
    const callerId =
      rec?.direction === 'inbound' ? rec.toPhone : rec?.fromPhone || getSignalWireConfig().fromNumber || '';
    const callerIdAttr = callerId && isValidPhone(callerId) ? ` callerId="${escapeXml(callerId)}"` : '';
    res
      .status(200)
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Please hold while I connect you with a specialist.</Say><Dial${callerIdAttr} timeout="25"><Number>${escapeXml(target)}</Number></Dial><Say>Our specialist is currently unavailable. Please leave a message or call back shortly.</Say><Hangup/></Response>`,
      );
  });

  // =========================================================================
  // BATCH OUTBOUND CAMPAIGN RUNNER (Paced server-side AI Agent calling queue)
  // =========================================================================
  interface ActiveCampaignRun {
    campaignId: string;
    workspaceId: string;
    userId: string;
    name: string;
    status: 'running' | 'paused' | 'completed';
    total: number;
    completedCount: number;
    answeredCount: number;
    failedCount: number;
    currentPhone: string;
    startedAt: string;
    cancelled: boolean;
  }
  const activeCampaignRuns = new Map<string, ActiveCampaignRun>();

  app.get(
    '/api/campaigns/status',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    (req: AuthedWorkspaceRequest, res) => {
      const wsId = req.workspace?.id || '';
      const uid = req.user?.uid || '';
      const runs = Array.from(activeCampaignRuns.values())
        .filter((r) => r.workspaceId === wsId && r.userId === uid)
        .map(({ cancelled: _c, ...pub }) => pub);
      res.json({ ok: true, runs });
    },
  );

  app.post(
    '/api/campaigns/:campaignId/stop',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    (req: AuthedWorkspaceRequest, res) => {
      const run = activeCampaignRuns.get(req.params.campaignId);
      if (run && run.workspaceId === req.workspace?.id && run.userId === req.user?.uid) {
        run.cancelled = true;
        run.status = 'paused';
      }
      res.json({ ok: true });
    },
  );

  app.post(
    '/api/campaigns/start',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const body = (req.body || {}) as {
          campaignId?: string;
          name?: string;
          phones?: string[];
          agentConfig?: unknown;
          fromNumber?: string;
        };
        const campaignId =
          typeof body.campaignId === 'string' && body.campaignId.trim()
            ? body.campaignId.trim().slice(0, 80)
            : `camp-${Date.now()}`;
        const sanitizedAgent = sanitizeAgentRuntimeConfig(body.agentConfig);
        if (!sanitizedAgent) {
          res.status(400).json({ error: 'Select an AI Voice Agent before launching a batch campaign.' });
          return;
        }
        const wsId = req.workspace?.id || '';
        const uid = req.user?.uid || '';
        const ownedRes = await resolveUserOwnedNumber({
          workspaceId: wsId,
          userId: uid,
          requestedFromNumber: typeof body.fromNumber === 'string' ? body.fromNumber.trim() : undefined,
          preferredProvider: 'signalwire',
          explicitAccessToken: req.accessToken,
        });
        if (!ownedRes.ok || !ownedRes.phoneNumber) {
          res.status(422).json({
            error: ownedRes.error || 'Purchase an active phone number before launching outbound campaigns.',
          });
          return;
        }
        const sw = getSignalWireConfig();
        if (!sw.projectId || !sw.apiToken || !sw.spaceHost) {
          res.status(422).json({ error: 'Call Server credentials are required to launch outbound campaigns.' });
          return;
        }
        const rawPhones = Array.isArray(body.phones) ? body.phones : [];
        const uniqueTargets = Array.from(
          new Set(
            rawPhones
              .map((p) => toE164Phone(String(p || ''), ownedRes.phoneNumber))
              .filter((p) => isValidPhone(p)),
          ),
        ).slice(0, 50);
        if (uniqueTargets.length === 0) {
          res.status(400).json({ error: 'Add at least one valid contact phone number for this campaign.' });
          return;
        }

        const existing = activeCampaignRuns.get(campaignId);
        if (existing && existing.status === 'running') {
          res.status(409).json({ error: 'This campaign is already running.' });
          return;
        }

        const run: ActiveCampaignRun = {
          campaignId,
          workspaceId: wsId,
          userId: uid,
          name: typeof body.name === 'string' ? body.name.trim().slice(0, 120) : 'Outbound Campaign',
          status: 'running',
          total: uniqueTargets.length,
          completedCount: 0,
          answeredCount: 0,
          failedCount: 0,
          currentPhone: uniqueTargets[0],
          startedAt: new Date().toISOString(),
          cancelled: false,
        };
        activeCampaignRuns.set(campaignId, run);
        const baseUrl = getBaseUrl(req);
        const fromE164 = ownedRes.phoneNumber;

        // Run paced dialing asynchronously (1 call every 9s, honoring cancellation)
        void (async () => {
          for (let i = 0; i < uniqueTargets.length; i += 1) {
            if (run.cancelled) break;
            const targetPhone = uniqueTargets[i];
            run.currentPhone = targetPhone;
            try {
              const lamlUrl = `${baseUrl}/api/twilio/stream-twiml/live?carrier=signalwire`;
              const form = new URLSearchParams({
                To: targetPhone,
                From: fromE164,
                Url: lamlUrl,
                StatusCallback: `${baseUrl}/api/webhooks/signalwire/call-status`,
              });
              form.append('StatusCallbackEvent', 'ringing');
              form.append('StatusCallbackEvent', 'answered');
              form.append('StatusCallbackEvent', 'completed');
              const callResp = await fetch(
                `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/Calls.json`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                  },
                  body: form,
                },
              );
              if (callResp.ok) {
                const callJson = (await callResp.json()) as { sid?: string };
                const callSid = callJson.sid || '';
                if (callSid) {
                  liveCallStore.set(callSid, {
                    status: 'ringing',
                    provider: 'signalwire',
                    direction: 'outbound',
                    fromPhone: fromE164,
                    toPhone: targetPhone,
                    workspaceId: wsId,
                    ownerUserId: uid,
                    pendingClipIds: [],
                    initiatedAt: Date.now(),
                    voiceMode: 'scripted-tts',
                    updatedAt: Date.now(),
                  });
                  attachLiveCallAgentBridge(callSid, sanitizedAgent);
                  run.answeredCount += 1;
                }
              } else {
                run.failedCount += 1;
              }
            } catch {
              run.failedCount += 1;
            }
            run.completedCount += 1;
            if (i < uniqueTargets.length - 1 && !run.cancelled) {
              await new Promise((r) => setTimeout(r, 9000));
            }
          }
          if (!run.cancelled) {
            run.status = 'completed';
            run.currentPhone = '';
          }
        })();

        res.json({
          ok: true,
          run: {
            campaignId: run.campaignId,
            status: run.status,
            total: run.total,
            completedCount: run.completedCount,
            answeredCount: run.answeredCount,
            failedCount: run.failedCount,
          },
        });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not start outbound campaign.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  // =========================================================================
  // REAL WHATSAPP BUSINESS CLOUD API CHANNEL, VOICE NOTES & INBOUND CALLS
  // =========================================================================
  interface StoredWhatsAppClip {
    clipId: string;
    workspaceId: string;
    ownerUserId: string;
    buffer: Buffer;
    mimeType: string;
    durationSec: number;
    voiceLabel: string;
    voiceSource: 'cloned' | 'agent' | 'customer';
    originalText: string;
    translatedText: string;
    detectedLanguage: string;
    targetLanguage: string;
    createdAt: number;
  }

  interface StoredWhatsAppIncomingCall {
    callId: string;
    workspaceId: string;
    ownerUserId: string;
    fromPhone: string;
    contactName: string;
    status: 'ringing' | 'accepted' | 'rejected' | 'ended';
    sdpOffer?: string;
    receivedAt: string;
    updatedAt: number;
  }

  const waVoiceClipStore = new Map<string, StoredWhatsAppClip>();
  const waIncomingCallStore = new Map<string, StoredWhatsAppIncomingCall>();

  function pruneWhatsAppStores() {
    const now = Date.now();
    for (const [id, clip] of waVoiceClipStore.entries()) {
      if (now - clip.createdAt > 4 * 60 * 60 * 1000) {
        waVoiceClipStore.delete(id);
      }
    }
    if (waVoiceClipStore.size > 250) {
      const sorted = Array.from(waVoiceClipStore.entries()).sort((a, b) => a[1].createdAt - b[1].createdAt);
      for (const [id] of sorted.slice(0, waVoiceClipStore.size - 200)) {
        waVoiceClipStore.delete(id);
      }
    }
    for (const [id, call] of waIncomingCallStore.entries()) {
      if (now - call.updatedAt > 10 * 60 * 1000) {
        waIncomingCallStore.delete(id);
      }
    }
  }

  function isAllowedMetaMediaUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:') return false;
      const host = parsed.hostname.toLowerCase();
      if (net.isIP(host)) return false;
      return (
        host === 'lookaside.fbsbx.com' ||
        host.endsWith('.fbsbx.com') ||
        host.endsWith('.fbcdn.net') ||
        host.endsWith('.facebook.com') ||
        host.endsWith('.whatsapp.net') ||
        host.endsWith('.whatsapp.com')
      );
    } catch {
      return false;
    }
  }

  function canManageWorkspaceWhatsApp(req: AuthedWorkspaceRequest): boolean {
    const role = req.workspaceMember?.role;
    if (role === 'owner' || role === 'admin') return true;
    return Boolean(req.workspace?.owner_id && req.workspace.owner_id === req.user?.uid);
  }

  async function detectAndTranslateWhatsAppText(params: {
    text: string;
    targetLanguage?: string;
  }): Promise<{ detectedLanguage: string; translatedText: string; englishText: string }> {
    const cleanText = String(params.text || '').trim().slice(0, 1200);
    const requestedTarget = String(params.targetLanguage || '').trim();
    if (!cleanText) {
      return { detectedLanguage: 'English', translatedText: '', englishText: '' };
    }
    if (!process.env.GEMINI_API_KEY) {
      return { detectedLanguage: 'English', translatedText: cleanText, englishText: cleanText };
    }
    const skipTranslation =
      !requestedTarget ||
      requestedTarget.toLowerCase() === 'original' ||
      requestedTarget.toLowerCase() === 'keep';

    try {
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction:
          'You are a natural, conversational multilingual translator for spoken WhatsApp voice notes and business messages. Detect the language of the input text, provide a concise natural English meaning, and translate into the requested target language (keeping natural spoken cadence, warmth, names, numbers, and prices intact). If no target translation is requested or the text is already in the target language, return the natural input text as translatedText.',
        input: JSON.stringify({
          text: cleanText,
          targetLanguage: skipTranslation ? 'SAME_AS_INPUT' : requestedTarget,
        }),
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              detectedLanguage: { type: 'string' },
              translatedText: { type: 'string' },
              englishText: { type: 'string' },
            },
            required: ['detectedLanguage', 'translatedText', 'englishText'],
          },
        },
      });
      const rawJson = typeof interaction.output_text === 'string' ? interaction.output_text.trim() : '';
      if (rawJson) {
        const parsed = JSON.parse(rawJson) as {
          detectedLanguage?: string;
          translatedText?: string;
          englishText?: string;
        };
        const detected = String(parsed.detectedLanguage || 'English').trim().slice(0, 40) || 'English';
        const translated =
          skipTranslation
            ? cleanText
            : String(parsed.translatedText || cleanText).trim().slice(0, 1200) || cleanText;
        const english = String(parsed.englishText || cleanText).trim().slice(0, 1200) || cleanText;
        return { detectedLanguage: detected, translatedText: translated, englishText: english };
      }
    } catch {
      // Fall back cleanly if Gemini is temporarily unavailable
    }
    return { detectedLanguage: 'English', translatedText: cleanText, englishText: cleanText };
  }

  async function uploadWhatsAppOggMedia(
    wa: ResolvedWhatsAppConfig,
    oggBuffer: Buffer,
  ): Promise<string> {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', 'audio/ogg');
    const blob = new Blob([new Uint8Array(oggBuffer)], { type: 'audio/ogg' });
    form.append('file', blob, 'voice-note.ogg');
    const resp = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(wa.phoneNumberId)}/media`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${wa.accessToken}`,
        },
        body: form,
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`WhatsApp media upload error (${resp.status}): ${errText.slice(0, 220)}`);
    }
    const json = (await resp.json()) as { id?: string };
    if (!json.id) {
      throw new Error('WhatsApp media upload did not return a media ID.');
    }
    return String(json.id);
  }

  async function sendWhatsAppAudioMessage(
    wa: ResolvedWhatsAppConfig,
    waDigits: string,
    mediaId: string,
  ): Promise<string> {
    const resp = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(wa.phoneNumberId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${wa.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: waDigits,
          type: 'audio',
          audio: { id: mediaId, voice: true },
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`WhatsApp voice note send error (${resp.status}): ${errText.slice(0, 220)}`);
    }
    const json = (await resp.json()) as { messages?: Array<{ id?: string }> };
    return json.messages?.[0]?.id || `wa-vn-${Date.now()}`;
  }

  async function downloadWhatsAppInboundMedia(
    wa: ResolvedWhatsAppConfig,
    mediaId: string,
  ): Promise<{ buffer: Buffer; mimeType: string } | null> {
    if (!wa.configured || !mediaId) return null;
    const metaResp = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(mediaId)}`,
      {
        headers: { Authorization: `Bearer ${wa.accessToken}` },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!metaResp.ok) return null;
    const metaJson = (await metaResp.json()) as { url?: string; mime_type?: string };
    if (!metaJson.url || !isAllowedMetaMediaUrl(metaJson.url)) {
      return null;
    }
    const mediaResp = await fetch(metaJson.url, {
      headers: { Authorization: `Bearer ${wa.accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!mediaResp.ok) return null;
    const arrBuf = await mediaResp.arrayBuffer();
    if (arrBuf.byteLength === 0 || arrBuf.byteLength > 10 * 1024 * 1024) {
      return null;
    }
    return {
      buffer: Buffer.from(arrBuf),
      mimeType: String(metaJson.mime_type || mediaResp.headers.get('content-type') || 'audio/ogg'),
    };
  }

  async function synthesizeWhatsAppVoiceNoteClip(params: {
    workspaceId: string;
    ownerUserId: string;
    text?: string;
    audioBase64?: string;
    mimeType?: string;
    voiceSource: 'cloned' | 'agent';
    agentConfig?: unknown;
    targetLanguage?: string;
    customerLanguage?: string;
    voiceProvider?: string;
    voiceId?: string;
    voiceName?: string;
    stylePrompt?: string;
    baseVoiceName?: string;
  }): Promise<StoredWhatsAppClip> {
    let originalText = typeof params.text === 'string' ? params.text.trim().slice(0, 1000) : '';
    if (!originalText && typeof params.audioBase64 === 'string' && params.audioBase64.trim()) {
      const cleanB64 = params.audioBase64.replace(/^data:[^;]+;base64,/, '').trim();
      if (cleanB64.length > 11 * 1024 * 1024) {
        throw new Error('Recorded voice note is too large (max 8 MB).');
      }
      const safeMime =
        typeof params.mimeType === 'string' && params.mimeType.startsWith('audio/')
          ? params.mimeType.split(';')[0].trim()
          : 'audio/webm';
      originalText = (await transcribeAudioWithFallback(safeMime, cleanB64)).trim().slice(0, 1000);
      if (!originalText) {
        throw new Error('Could not hear clear speech in your recording. Please try speaking closer to the mic.');
      }
    }
    if (!originalText) {
      throw new Error('Enter a message or record your voice to create a WhatsApp voice note.');
    }

    let effectiveTarget = String(params.targetLanguage || 'original').trim();
    if (effectiveTarget.toLowerCase() === 'auto') {
      effectiveTarget =
        params.customerLanguage && params.customerLanguage.trim()
          ? params.customerLanguage.trim()
          : 'original';
    }

    const translated = await detectAndTranslateWhatsAppText({
      text: originalText,
      targetLanguage: effectiveTarget,
    });
    const spokenText = translated.translatedText || originalText;
    const resolvedTargetLang =
      effectiveTarget.toLowerCase() === 'original' ? translated.detectedLanguage : effectiveTarget;

    // Resolve voice synthesis settings (Cloned Voice vs AI Agent Voice)
    let voiceProvider = typeof params.voiceProvider === 'string' ? params.voiceProvider.trim() : '';
    let voiceId = typeof params.voiceId === 'string' ? params.voiceId.trim() : '';
    let stylePrompt = typeof params.stylePrompt === 'string' ? params.stylePrompt.trim() : '';
    let baseVoiceName = typeof params.baseVoiceName === 'string' ? params.baseVoiceName.trim() : '';
    let voiceLabel = typeof params.voiceName === 'string' ? params.voiceName.trim() : '';

    if (params.voiceSource === 'agent') {
      const runtimeAgent = sanitizeAgentRuntimeConfig(params.agentConfig);
      if (runtimeAgent) {
        voiceProvider =
          runtimeAgent.voiceEngine === 'cloned-voice' && runtimeAgent.voiceProvider
            ? runtimeAgent.voiceProvider
            : getDeepgramApiKey()
              ? 'deepgram-aura'
              : 'gemini-tts';
        voiceId =
          runtimeAgent.voiceEngine === 'cloned-voice'
            ? runtimeAgent.voiceId || voiceId
            : runtimeAgent.auraVoiceModel || voiceId;
        baseVoiceName = runtimeAgent.baseVoiceName || baseVoiceName || 'Thalia';
        voiceLabel = voiceLabel || `${runtimeAgent.name} (AI Agent)`;
      } else {
        voiceProvider = getDeepgramApiKey() ? 'deepgram-aura' : 'gemini-tts';
        baseVoiceName = baseVoiceName || 'Thalia';
        voiceLabel = voiceLabel || 'AI Agent Voice';
      }
    } else {
      // Cloned Voice: load workspace active voice if not passed explicitly
      if (!voiceProvider && isSupabaseServerConfigured() && params.workspaceId) {
        const db = getSupabaseServiceClient() || getSupabaseAdmin();
        const { data: wsRow } = await db
          .from('workspaces')
          .select('voice_provider, voice_id, voice_name, voice_style_prompt, base_voice_name')
          .eq('id', params.workspaceId)
          .maybeSingle();
        if (wsRow) {
          voiceProvider = String(wsRow.voice_provider || '');
          voiceId = String(wsRow.voice_id || '');
          stylePrompt = String(wsRow.voice_style_prompt || '');
          baseVoiceName = String(wsRow.base_voice_name || '');
          voiceLabel = voiceLabel || String(wsRow.voice_name || 'My Cloned Voice');
        }
      }
      if (!voiceProvider) {
        voiceProvider = 'gemini-tts';
      }
      voiceLabel = voiceLabel || 'My Cloned Voice';
    }

    // For non-English languages, Deepgram Aura-2 English voices can struggle with non-Latin/African languages;
    // keep cloned Fish/ElevenLabs voices untouched (they are natively multilingual!), and use gemini-tts for non-English agent voices.
    const isNonEnglish =
      resolvedTargetLang &&
      resolvedTargetLang.toLowerCase() !== 'english' &&
      resolvedTargetLang.toLowerCase() !== 'original';
    if (params.voiceSource === 'agent' && isNonEnglish && voiceProvider === 'deepgram-aura') {
      voiceProvider = 'gemini-tts';
      stylePrompt = `Speak naturally and warmly in ${resolvedTargetLang}.`;
    }

    const rawClip = await synthesizeVoiceClip({
      text: spokenText,
      voiceProvider,
      voiceId: voiceId || undefined,
      stylePrompt: stylePrompt || undefined,
      baseVoiceName: baseVoiceName || undefined,
    });

    const ogg = await convertAudioToOggOpus(rawClip.buffer, extensionFromAudioMime(rawClip.mimeType));
    pruneWhatsAppStores();
    const clipId = `wavn-${crypto.randomBytes(8).toString('hex')}`;
    const stored: StoredWhatsAppClip = {
      clipId,
      workspaceId: params.workspaceId,
      ownerUserId: params.ownerUserId,
      buffer: ogg.buffer,
      mimeType: ogg.mimeType,
      durationSec: ogg.durationSec,
      voiceLabel,
      voiceSource: params.voiceSource,
      originalText,
      translatedText: spokenText,
      detectedLanguage: translated.detectedLanguage,
      targetLanguage: resolvedTargetLang,
      createdAt: Date.now(),
    };
    waVoiceClipStore.set(clipId, stored);
    return stored;
  }

  app.get(
    '/api/whatsapp/status',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      pruneWhatsAppStores();
      const wa = await getWorkspaceWhatsAppConfig(req.workspace?.id);
      const embeddedSignup = getMetaEmbeddedSignupConfig();
      const baseUrl = getBaseUrl(req);
      const pendingCallsCount = Array.from(waIncomingCallStore.values()).filter(
        (c) => c.workspaceId === req.workspace?.id && c.status === 'ringing',
      ).length;
      res.json({
        configured: wa.configured,
        source: wa.source,
        phoneNumberId: wa.phoneNumberId,
        wabaId: wa.wabaId,
        displayPhone:
          wa.displayPhone || (wa.phoneNumberId ? `Phone ID ${wa.phoneNumberId.slice(-6)}` : ''),
        verifiedName: wa.verifiedName,
        tokenHint: wa.tokenHint,
        connectedAt: wa.connectedAt || '',
        verifyTokenConfigured: Boolean(wa.verifyToken),
        webhookUrl: `${baseUrl}/api/webhooks/whatsapp`,
        signalwireVoiceWebhookUrl: `${baseUrl}/api/webhooks/signalwire/call`,
        voiceNotesSupported: true,
        callingSupported: true,
        webhookFields: ['messages', 'calls'],
        pendingCallsCount,
        embeddedSignup,
        canManageConnection: canManageWorkspaceWhatsApp(req),
      });
    },
  );

  // Per-workspace WhatsApp connection: Primary 1-click Meta Embedded Signup
  app.post(
    '/api/whatsapp/embedded-signup/complete',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        if (!req.workspace?.id || !req.user?.uid) {
          res.status(401).json({ error: 'Workspace session required.' });
          return;
        }
        if (!canManageWorkspaceWhatsApp(req)) {
          res.status(403).json({ error: 'Only workspace owners or admins can connect a WhatsApp number.' });
          return;
        }
        const body = (req.body || {}) as {
          code?: string;
          phoneNumberId?: string;
          wabaId?: string;
        };
        const exchanged = await exchangeMetaEmbeddedSignupCode({
          code: String(body.code || ''),
          phoneNumberId: typeof body.phoneNumberId === 'string' ? body.phoneNumberId : undefined,
          wabaId: typeof body.wabaId === 'string' ? body.wabaId : undefined,
        });
        const staffName =
          req.workspaceMember?.display_name || req.user.displayName || req.user.email || 'Owner';
        await saveWorkspaceWhatsAppConnection({
          workspaceId: req.workspace.id,
          ownerUserId: req.user.uid,
          record: {
            phoneNumberId: exchanged.phoneNumberId,
            wabaId: exchanged.wabaId || undefined,
            displayPhone: exchanged.displayPhone || `Phone ID ${exchanged.phoneNumberId.slice(-6)}`,
            verifiedName: exchanged.verifiedName || undefined,
            encryptedAccessToken: encryptWaAccessToken(exchanged.accessToken),
            tokenHint: maskTokenHint(exchanged.accessToken),
            connectionMode: 'embedded',
            connectedAt: new Date().toISOString(),
            connectedByUid: req.user.uid,
            connectedByName: staffName,
          },
        });
        res.json({
          ok: true,
          source: 'workspace_embedded',
          phoneNumberId: exchanged.phoneNumberId,
          wabaId: exchanged.wabaId,
          displayPhone: exchanged.displayPhone,
          verifiedName: exchanged.verifiedName,
        });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not complete Meta WhatsApp signup.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  // Per-workspace WhatsApp connection: Manual BYO Cloud API fallback
  app.post(
    '/api/whatsapp/connection',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        if (!req.workspace?.id || !req.user?.uid) {
          res.status(401).json({ error: 'Workspace session required.' });
          return;
        }
        if (!canManageWorkspaceWhatsApp(req)) {
          res.status(403).json({ error: 'Only workspace owners or admins can connect a WhatsApp number.' });
          return;
        }
        const body = (req.body || {}) as {
          phoneNumberId?: string;
          accessToken?: string;
          wabaId?: string;
          displayPhone?: string;
        };
        const phoneNumberId = String(body.phoneNumberId || '').trim();
        const accessToken = String(body.accessToken || '').trim();
        const wabaId = String(body.wabaId || '').trim();
        if (wabaId && !isValidMetaNumericId(wabaId)) {
          res.status(400).json({ error: 'WABA ID must be a numeric Meta ID.' });
          return;
        }

        const verified = await validateMetaPhoneNumberCredentials({ phoneNumberId, accessToken });
        const displayPhone =
          verified.displayPhone ||
          String(body.displayPhone || '').trim() ||
          `Phone ID ${phoneNumberId.slice(-6)}`;

        const staffName =
          req.workspaceMember?.display_name || req.user.displayName || req.user.email || 'Owner';
        await saveWorkspaceWhatsAppConnection({
          workspaceId: req.workspace.id,
          ownerUserId: req.user.uid,
          record: {
            phoneNumberId,
            wabaId: wabaId || undefined,
            displayPhone,
            verifiedName: verified.verifiedName || undefined,
            encryptedAccessToken: encryptWaAccessToken(accessToken),
            tokenHint: maskTokenHint(accessToken),
            connectionMode: 'manual',
            connectedAt: new Date().toISOString(),
            connectedByUid: req.user.uid,
            connectedByName: staffName,
          },
        });
        res.json({
          ok: true,
          source: 'workspace_manual',
          phoneNumberId,
          wabaId,
          displayPhone,
          verifiedName: verified.verifiedName,
        });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not connect WhatsApp Business credentials.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  app.delete(
    '/api/whatsapp/connection',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        if (!req.workspace?.id) {
          res.status(401).json({ error: 'Workspace session required.' });
          return;
        }
        if (!canManageWorkspaceWhatsApp(req)) {
          res.status(403).json({ error: 'Only workspace owners or admins can disconnect WhatsApp.' });
          return;
        }
        await deleteWorkspaceWhatsAppConnection(req.workspace.id);
        res.json({ ok: true });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not disconnect WhatsApp account.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  app.get(
    '/api/whatsapp/media/:clipId',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    (req: AuthedWorkspaceRequest, res) => {
      const clipId = String(req.params.clipId || '').trim();
      const clip = waVoiceClipStore.get(clipId);
      if (!clip || clip.workspaceId !== req.workspace?.id) {
        res.status(404).json({ error: 'Voice note audio expired or not found.' });
        return;
      }
      res.setHeader('Content-Type', clip.mimeType || 'audio/ogg');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.send(clip.buffer);
    },
  );

  app.post(
    '/api/whatsapp/send',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const body = (req.body || {}) as {
          toPhone?: string;
          contactName?: string;
          message?: string;
          body?: string;
          targetLanguage?: string;
          customerLanguage?: string;
        };
        const wa = await getWorkspaceWhatsAppConfig(req.workspace?.id);
        const cleanedTo = toE164Phone(body.toPhone || '');
        if (!isValidPhone(cleanedTo)) {
          res.status(400).json({ error: 'Enter a valid E.164 WhatsApp phone number (e.g. +2348012345678).' });
          return;
        }
        const rawInput = typeof body.message === 'string' && body.message.trim() ? body.message : body.body;
        const originalText = typeof rawInput === 'string' ? rawInput.trim().slice(0, 1600) : '';
        if (!originalText) {
          res.status(400).json({ error: 'Enter a WhatsApp message to send.' });
          return;
        }
        if (!wa.configured) {
          res.status(422).json({
            error:
              'WhatsApp Business Cloud API is not connected yet. Set WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID on the server to send live WhatsApp messages.',
          });
          return;
        }

        let effectiveTarget = String(body.targetLanguage || 'original').trim();
        if (effectiveTarget.toLowerCase() === 'auto') {
          effectiveTarget =
            body.customerLanguage && body.customerLanguage.trim() ? body.customerLanguage.trim() : 'original';
        }
        let textToSend = originalText;
        let storedBody = originalText;
        let detectedLanguage = 'English';
        let translatedTarget = '';
        if (effectiveTarget && effectiveTarget.toLowerCase() !== 'original') {
          const translated = await detectAndTranslateWhatsAppText({
            text: originalText,
            targetLanguage: effectiveTarget,
          });
          detectedLanguage = translated.detectedLanguage;
          if (
            translated.translatedText &&
            translated.translatedText.toLowerCase() !== originalText.toLowerCase()
          ) {
            textToSend = translated.translatedText;
            translatedTarget = effectiveTarget;
            storedBody = encodeWhatsAppRichBody({
              kind: 'translated_text',
              originalText,
              translatedText: textToSend,
              detectedLanguage,
              targetLanguage: effectiveTarget,
            });
          }
        }

        const waDigits = cleanedTo.replace(/\D/g, '');
        const graphResp = await fetch(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(wa.phoneNumberId)}/messages`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${wa.accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              recipient_type: 'individual',
              to: waDigits,
              type: 'text',
              text: { preview_url: false, body: textToSend },
            }),
            signal: AbortSignal.timeout(8000),
          },
        );
        if (!graphResp.ok) {
          const errText = await graphResp.text().catch(() => '');
          res.status(422).json({ error: `WhatsApp Cloud API error (${graphResp.status}): ${errText.slice(0, 220)}` });
          return;
        }
        const graphJson = (await graphResp.json()) as { messages?: Array<{ id?: string }> };
        const providerMessageId = graphJson.messages?.[0]?.id || `wa-${Date.now()}`;
        const staffName =
          req.workspaceMember?.display_name || req.user?.displayName || req.user?.email || 'Member';
        let savedId = '';
        if (isSupabaseServerConfigured() && req.workspace?.id && req.user?.uid) {
          const { data: row } = await getSupabaseAdmin()
            .from('sms_messages')
            .insert({
              workspace_id: req.workspace.id,
              owner_user_id: req.user.uid,
              from_phone: wa.displayPhone || wa.phoneNumberId,
              to_phone: cleanedTo,
              contact_phone: cleanedTo,
              contact_name: (body.contactName || cleanedTo).trim().slice(0, 120),
              direction: 'outbound',
              body: storedBody,
              status: 'sent',
              provider: 'whatsapp',
              provider_message_id: providerMessageId,
              cost_cents: 0,
              handled_by_uid: req.user.uid,
              handled_by_name: staffName,
            })
            .select('id')
            .single();
          savedId = row?.id ? String(row.id) : '';
        }
        res.json({
          ok: true,
          id: savedId,
          providerMessageId,
          status: 'sent',
          sentText: textToSend,
          targetLanguage: translatedTarget || detectedLanguage,
        });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not send WhatsApp message.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  app.post(
    '/api/whatsapp/preview-voice-note',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const body = (req.body || {}) as {
          text?: string;
          audioBase64?: string;
          mimeType?: string;
          voiceSource?: 'cloned' | 'agent';
          agentConfig?: unknown;
          targetLanguage?: string;
          customerLanguage?: string;
          voiceProvider?: string;
          voiceId?: string;
          voiceName?: string;
          stylePrompt?: string;
          baseVoiceName?: string;
        };
        if (!req.workspace?.id || !req.user?.uid) {
          res.status(401).json({ error: 'Workspace session required.' });
          return;
        }
        const clip = await synthesizeWhatsAppVoiceNoteClip({
          workspaceId: req.workspace.id,
          ownerUserId: req.user.uid,
          text: body.text,
          audioBase64: body.audioBase64,
          mimeType: body.mimeType,
          voiceSource: body.voiceSource === 'agent' ? 'agent' : 'cloned',
          agentConfig: body.agentConfig,
          targetLanguage: body.targetLanguage,
          customerLanguage: body.customerLanguage,
          voiceProvider: body.voiceProvider,
          voiceId: body.voiceId,
          voiceName: body.voiceName,
          stylePrompt: body.stylePrompt,
          baseVoiceName: body.baseVoiceName,
        });
        res.json({
          ok: true,
          clipId: clip.clipId,
          audioBase64: clip.buffer.toString('base64'),
          mimeType: clip.mimeType,
          durationSec: clip.durationSec,
          voiceLabel: clip.voiceLabel,
          voiceSource: clip.voiceSource,
          originalText: clip.originalText,
          translatedText: clip.translatedText,
          detectedLanguage: clip.detectedLanguage,
          targetLanguage: clip.targetLanguage,
        });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not generate WhatsApp voice note preview.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  app.post(
    '/api/whatsapp/send-voice-note',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const body = (req.body || {}) as {
          toPhone?: string;
          contactName?: string;
          clipId?: string;
          text?: string;
          audioBase64?: string;
          mimeType?: string;
          voiceSource?: 'cloned' | 'agent';
          agentConfig?: unknown;
          targetLanguage?: string;
          customerLanguage?: string;
          voiceProvider?: string;
          voiceId?: string;
          voiceName?: string;
          stylePrompt?: string;
          baseVoiceName?: string;
        };
        const wa = await getWorkspaceWhatsAppConfig(req.workspace?.id);
        const cleanedTo = toE164Phone(body.toPhone || '');
        if (!isValidPhone(cleanedTo)) {
          res.status(400).json({ error: 'Enter a valid E.164 WhatsApp phone number (e.g. +2348012345678).' });
          return;
        }
        if (!wa.configured) {
          res.status(422).json({
            error:
              'Connect your WhatsApp Business number first (via Connect WhatsApp), or use Preview Voice Note to test your voice right now.',
          });
          return;
        }
        if (!req.workspace?.id || !req.user?.uid) {
          res.status(401).json({ error: 'Workspace session required.' });
          return;
        }

        let clip: StoredWhatsAppClip | undefined;
        if (typeof body.clipId === 'string' && body.clipId.trim()) {
          const cached = waVoiceClipStore.get(body.clipId.trim());
          if (cached && cached.workspaceId === req.workspace.id) {
            clip = cached;
          }
        }
        if (!clip) {
          clip = await synthesizeWhatsAppVoiceNoteClip({
            workspaceId: req.workspace.id,
            ownerUserId: req.user.uid,
            text: body.text,
            audioBase64: body.audioBase64,
            mimeType: body.mimeType,
            voiceSource: body.voiceSource === 'agent' ? 'agent' : 'cloned',
            agentConfig: body.agentConfig,
            targetLanguage: body.targetLanguage,
            customerLanguage: body.customerLanguage,
            voiceProvider: body.voiceProvider,
            voiceId: body.voiceId,
            voiceName: body.voiceName,
            stylePrompt: body.stylePrompt,
            baseVoiceName: body.baseVoiceName,
          });
        }

        const mediaId = await uploadWhatsAppOggMedia(wa, clip.buffer);
        const waDigits = cleanedTo.replace(/\D/g, '');
        const providerMessageId = await sendWhatsAppAudioMessage(wa, waDigits, mediaId);

        const richBody = encodeWhatsAppRichBody({
          kind: 'voice_note',
          clipId: clip.clipId,
          voiceLabel: clip.voiceLabel,
          voiceSource: clip.voiceSource,
          originalText: clip.originalText,
          translatedText: clip.translatedText,
          detectedLanguage: clip.detectedLanguage,
          targetLanguage: clip.targetLanguage,
          durationSec: clip.durationSec,
        });

        const staffName =
          req.workspaceMember?.display_name || req.user?.displayName || req.user?.email || 'Member';
        let savedId = '';
        if (isSupabaseServerConfigured()) {
          const { data: row } = await getSupabaseAdmin()
            .from('sms_messages')
            .insert({
              workspace_id: req.workspace.id,
              owner_user_id: req.user.uid,
              from_phone: wa.displayPhone || wa.phoneNumberId,
              to_phone: cleanedTo,
              contact_phone: cleanedTo,
              contact_name: (body.contactName || cleanedTo).trim().slice(0, 120),
              direction: 'outbound',
              body: richBody,
              status: 'sent',
              provider: 'whatsapp',
              provider_message_id: providerMessageId,
              cost_cents: 0,
              handled_by_uid: req.user.uid,
              handled_by_name: staffName,
            })
            .select('id')
            .single();
          savedId = row?.id ? String(row.id) : '';
        }

        res.json({
          ok: true,
          id: savedId,
          providerMessageId,
          clipId: clip.clipId,
          audioBase64: clip.buffer.toString('base64'),
          mimeType: clip.mimeType,
          durationSec: clip.durationSec,
          voiceLabel: clip.voiceLabel,
          originalText: clip.originalText,
          translatedText: clip.translatedText,
          targetLanguage: clip.targetLanguage,
          status: 'sent',
        });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not send WhatsApp voice note.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  app.post(
    '/api/whatsapp/ai-draft',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const body = (req.body || {}) as {
          agentConfig?: unknown;
          customerMessage?: string;
          history?: Array<{ from?: string; text?: string }>;
          targetLanguage?: string;
        };
        const agent = sanitizeAgentRuntimeConfig(body.agentConfig);
        if (!agent) {
          res.status(400).json({ error: 'Select an AI agent first.' });
          return;
        }
        const customerMessage =
          typeof body.customerMessage === 'string' ? body.customerMessage.trim().slice(0, 600) : '';
        if (!customerMessage) {
          res.status(400).json({ error: 'Select a customer message or enter a prompt to draft a reply.' });
          return;
        }
        const history = Array.isArray(body.history)
          ? body.history
              .slice(-8)
              .map((h) => ({
                from: (h?.from === 'caller' ? 'caller' : 'agent') as 'caller' | 'agent',
                text: String(h?.text || '').slice(0, 300),
              }))
              .filter((h) => h.text)
          : [];
        const reply = await generateVoiceAgentReply({
          agent,
          callerText: customerMessage,
          history,
        });
        let finalDraft = reply;
        const targetLang = typeof body.targetLanguage === 'string' ? body.targetLanguage.trim() : '';
        if (
          reply &&
          targetLang &&
          targetLang.toLowerCase() !== 'original' &&
          targetLang.toLowerCase() !== 'auto'
        ) {
          const translated = await detectAndTranslateWhatsAppText({
            text: reply,
            targetLanguage: targetLang,
          });
          finalDraft = translated.translatedText || reply;
        }
        res.json({ ok: true, draft: finalDraft });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not draft WhatsApp AI reply.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  app.get(
    '/api/whatsapp/calls/pending',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    (req: AuthedWorkspaceRequest, res) => {
      pruneWhatsAppStores();
      const calls = Array.from(waIncomingCallStore.values())
        .filter((c) => c.workspaceId === req.workspace?.id && c.status === 'ringing')
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((c) => ({
          callId: c.callId,
          fromPhone: c.fromPhone,
          contactName: c.contactName,
          status: c.status,
          hasSdpOffer: Boolean(c.sdpOffer),
          receivedAt: c.receivedAt,
        }));
      res.json({ ok: true, calls });
    },
  );

  app.post(
    '/api/whatsapp/calls/:callId/accept',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const callId = String(req.params.callId || '').trim();
        const stored = waIncomingCallStore.get(callId);
        if (!stored || stored.workspaceId !== req.workspace?.id) {
          res.status(404).json({ error: 'Incoming WhatsApp call not found or already ended.' });
          return;
        }
        const body = (req.body || {}) as { sdpAnswer?: string };
        const wa = await getWorkspaceWhatsAppConfig(req.workspace?.id);
        let metaAccepted = false;
        if (wa.configured && typeof body.sdpAnswer === 'string' && body.sdpAnswer.trim()) {
          const resp = await fetch(
            `https://graph.facebook.com/v21.0/${encodeURIComponent(wa.phoneNumberId)}/calls`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${wa.accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                messaging_product: 'whatsapp',
                call_id: callId,
                action: 'accept',
                session: {
                  sdp_type: 'answer',
                  sdp: body.sdpAnswer.trim(),
                },
              }),
              signal: AbortSignal.timeout(8000),
            },
          );
          metaAccepted = resp.ok;
        }
        stored.status = 'accepted';
        stored.updatedAt = Date.now();
        res.json({
          ok: true,
          metaAccepted,
          call: {
            callId: stored.callId,
            fromPhone: stored.fromPhone,
            contactName: stored.contactName,
            status: stored.status,
            hasSdpOffer: Boolean(stored.sdpOffer),
            receivedAt: stored.receivedAt,
          },
        });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not accept WhatsApp call.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  app.post(
    '/api/whatsapp/calls/:callId/reject',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const callId = String(req.params.callId || '').trim();
        const stored = waIncomingCallStore.get(callId);
        if (!stored || stored.workspaceId !== req.workspace?.id) {
          res.status(404).json({ error: 'Incoming WhatsApp call not found.' });
          return;
        }
        const wa = await getWorkspaceWhatsAppConfig(req.workspace?.id);
        if (wa.configured) {
          await fetch(
            `https://graph.facebook.com/v21.0/${encodeURIComponent(wa.phoneNumberId)}/calls`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${wa.accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                messaging_product: 'whatsapp',
                call_id: callId,
                action: 'reject',
              }),
              signal: AbortSignal.timeout(8000),
            },
          ).catch(() => {});
        }
        stored.status = 'rejected';
        stored.updatedAt = Date.now();
        res.json({ ok: true, callId, status: 'rejected' });
      } catch (err) {
        const formatted = formatFriendlyError(err, 'Could not reject WhatsApp call.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  // Meta WhatsApp Business Webhook verification & multi-workspace phone_number_id routing
  app.get('/api/webhooks/whatsapp', (req, res) => {
    const wa = getPlatformDefaultWhatsAppConfig();
    const mode = String(req.query['hub.mode'] || '');
    const token = String(req.query['hub.verify_token'] || '');
    const challenge = String(req.query['hub.challenge'] || '');
    if (mode === 'subscribe' && wa.verifyToken && safeCompareSecret(token, wa.verifyToken)) {
      res.status(200).type('text/plain').send(challenge);
      return;
    }
    res.status(403).send('Forbidden');
  });

  app.post('/api/webhooks/whatsapp', async (req, res) => {
    try {
      const platformWa = getPlatformDefaultWhatsAppConfig();
      if (platformWa.appSecret) {
        const sigHeader = String(req.headers['x-hub-signature-256'] || '');
        const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
        if (!rawBody || !sigHeader.startsWith('sha256=')) {
          res.status(401).send('Invalid signature');
          return;
        }
        const expected = `sha256=${crypto.createHmac('sha256', platformWa.appSecret).update(rawBody).digest('hex')}`;
        if (!safeCompareSecret(sigHeader, expected)) {
          res.status(401).send('Invalid signature');
          return;
        }
      }

      const payload = req.body as {
        entry?: Array<{
          changes?: Array<{
            field?: string;
            value?: {
              metadata?: { display_phone_number?: string; phone_number_id?: string };
              contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
              messages?: Array<{
                id?: string;
                from?: string;
                type?: string;
                text?: { body?: string };
                audio?: { id?: string; mime_type?: string; voice?: boolean };
              }>;
              calls?: Array<{
                id?: string;
                from?: string;
                event?: string;
                status?: string;
                session?: { sdp_type?: string; sdp?: string };
              }>;
            };
          }>;
        }>;
      };
      const change = payload?.entry?.[0]?.changes?.[0];
      const value = change?.value;

      if (!value || !isSupabaseServerConfigured()) {
        res.status(200).json({ ok: true });
        return;
      }

      const incomingPhoneNumberId = String(value.metadata?.phone_number_id || '').trim();
      const route = await resolveWebhookWorkspaceRoute(incomingPhoneNumberId);
      if (!route) {
        res.status(200).json({ ok: true });
        return;
      }

      const db = getSupabaseServiceClient() || getSupabaseAdmin();
      const wa = route.waConfig;
      const ownerRow = {
        workspace_id: route.workspaceId,
        user_id: route.ownerUserId,
        agents: route.agents,
      };
      const safetyObj = route.safety;

      // 1) Handle Inbound WhatsApp Voice Call webhook events (Meta `calls` field)
      const incomingCall = value.calls?.[0];
      if (incomingCall?.id) {
        pruneWhatsAppStores();
        const callId = String(incomingCall.id);
        const fromDigits = String(incomingCall.from || '').replace(/\D/g, '');
        const fromPhone = fromDigits ? `+${fromDigits}` : 'WhatsApp Caller';
        const callerName = value.contacts?.[0]?.profile?.name || fromPhone;
        const eventType = String(incomingCall.event || incomingCall.status || '').toLowerCase();
        if (eventType === 'terminate' || eventType === 'ended' || eventType === 'rejected') {
          const existing = waIncomingCallStore.get(callId);
          if (existing) {
            existing.status = 'ended';
            existing.updatedAt = Date.now();
          }
        } else if (safetyObj.whatsappInboundCallsEnabled === true) {
          waIncomingCallStore.set(callId, {
            callId,
            workspaceId: ownerRow.workspace_id,
            ownerUserId: ownerRow.user_id,
            fromPhone,
            contactName: callerName.slice(0, 120),
            status: 'ringing',
            sdpOffer: incomingCall.session?.sdp,
            receivedAt: new Date().toISOString(),
            updatedAt: Date.now(),
          });
        }
        res.status(200).json({ ok: true });
        return;
      }

      // 2) Handle Inbound WhatsApp Text & Voice Notes (`messages` field)
      const incoming = value.messages?.[0];
      const fromWa = incoming?.from ? `+${incoming.from.replace(/\D/g, '')}` : '';
      const contactName = value.contacts?.[0]?.profile?.name || fromWa;

      if (!incoming || !fromWa) {
        res.status(200).json({ ok: true });
        return;
      }

      let customerTextForAi = '';
      let detectedCustomerLang = 'English';
      let storedInboundBody = '';
      let inboundWasVoiceNote = false;

      if (incoming.type === 'audio' && incoming.audio?.id) {
        inboundWasVoiceNote = true;
        const downloaded = await downloadWhatsAppInboundMedia(wa, incoming.audio.id);
        let transcript = '';
        let clipId = '';
        let durationSec = 5;
        if (downloaded) {
          const safeMime = downloaded.mimeType.split(';')[0].trim() || 'audio/ogg';
          transcript = (
            await transcribeAudioWithFallback(safeMime, downloaded.buffer.toString('base64')).catch(() => '')
          ).trim();
          durationSec = Math.max(1, Math.min(180, Math.round(downloaded.buffer.length / 4000)));
          pruneWhatsAppStores();
          clipId = `wavn-in-${crypto.randomBytes(6).toString('hex')}`;
          const analysis = transcript
            ? await detectAndTranslateWhatsAppText({ text: transcript, targetLanguage: 'English' })
            : { detectedLanguage: 'Unknown', translatedText: '', englishText: '' };
          detectedCustomerLang = analysis.detectedLanguage || 'English';
          customerTextForAi = analysis.englishText || transcript;
          waVoiceClipStore.set(clipId, {
            clipId,
            workspaceId: ownerRow.workspace_id,
            ownerUserId: ownerRow.user_id,
            buffer: downloaded.buffer,
            mimeType: safeMime,
            durationSec,
            voiceLabel: contactName.slice(0, 60),
            voiceSource: 'customer',
            originalText: transcript || '(Voice note audio received)',
            translatedText:
              analysis.englishText && analysis.englishText.toLowerCase() !== transcript.toLowerCase()
                ? analysis.englishText
                : transcript || '(Voice note audio received)',
            detectedLanguage: detectedCustomerLang,
            targetLanguage: 'English',
            createdAt: Date.now(),
          });
          storedInboundBody = encodeWhatsAppRichBody({
            kind: 'voice_note',
            clipId,
            voiceLabel: contactName.slice(0, 60),
            voiceSource: 'customer',
            originalText: transcript || '(Voice note audio received)',
            translatedText:
              analysis.englishText && analysis.englishText.toLowerCase() !== transcript.toLowerCase()
                ? analysis.englishText
                : undefined,
            detectedLanguage: detectedCustomerLang,
            durationSec,
          });
        } else {
          storedInboundBody = encodeWhatsAppRichBody({
            kind: 'voice_note',
            voiceLabel: contactName.slice(0, 60),
            voiceSource: 'customer',
            originalText: '(Voice note received — configure WhatsApp access token to transcribe)',
            durationSec: 3,
          });
        }
      } else if (incoming.text?.body?.trim()) {
        const msgText = incoming.text.body.trim().slice(0, 1600);
        const analysis =
          safetyObj.whatsappAutoTranslateEnabled !== false
            ? await detectAndTranslateWhatsAppText({ text: msgText, targetLanguage: 'English' })
            : { detectedLanguage: 'English', translatedText: msgText, englishText: msgText };
        detectedCustomerLang = analysis.detectedLanguage || 'English';
        customerTextForAi = msgText;
        if (
          detectedCustomerLang.toLowerCase() !== 'english' &&
          analysis.englishText &&
          analysis.englishText.toLowerCase() !== msgText.toLowerCase()
        ) {
          storedInboundBody = encodeWhatsAppRichBody({
            kind: 'translated_text',
            originalText: msgText,
            translatedText: analysis.englishText,
            detectedLanguage: detectedCustomerLang,
            targetLanguage: 'English',
          });
        } else {
          storedInboundBody = msgText;
        }
      } else {
        res.status(200).json({ ok: true });
        return;
      }

      await db.from('sms_messages').insert({
        workspace_id: ownerRow.workspace_id,
        owner_user_id: ownerRow.user_id,
        from_phone: fromWa,
        to_phone: wa.displayPhone || wa.phoneNumberId || 'whatsapp',
        contact_phone: fromWa,
        contact_name: contactName.slice(0, 120),
        direction: 'inbound',
        body: storedInboundBody,
        status: 'received',
        provider: 'whatsapp',
        provider_message_id: incoming.id || `wa-in-${Date.now()}`,
        cost_cents: 0,
      });

      // 3) Optional AI Auto-Reply (Text or Multilingual Cloned/AI Voice Note)
      if (
        customerTextForAi &&
        safetyObj.whatsappAutoReplyEnabled === true &&
        wa.configured &&
        Array.isArray(ownerRow.agents)
      ) {
        const assignedId = String(safetyObj.whatsappAssignedAgentId || '');
        const pickedRaw =
          (ownerRow.agents as Record<string, unknown>[]).find((a) => a?.id === assignedId) ||
          (ownerRow.agents as Record<string, unknown>[]).find((a) => Boolean(a?.active)) ||
          (ownerRow.agents as Record<string, unknown>[])[0];
        const runtimeAgent = sanitizeAgentRuntimeConfig(pickedRaw);
        if (runtimeAgent) {
          const aiReply = await generateVoiceAgentReply({
            agent: runtimeAgent,
            callerText: customerTextForAi,
          });
          if (aiReply) {
            const shouldReplyAsVoiceNote =
              safetyObj.whatsappVoiceNoteAutoReply === true || inboundWasVoiceNote;
            if (shouldReplyAsVoiceNote) {
              try {
                const clip = await synthesizeWhatsAppVoiceNoteClip({
                  workspaceId: ownerRow.workspace_id,
                  ownerUserId: ownerRow.user_id,
                  text: aiReply,
                  voiceSource: 'agent',
                  agentConfig: pickedRaw,
                  targetLanguage:
                    detectedCustomerLang && detectedCustomerLang !== 'Unknown'
                      ? detectedCustomerLang
                      : 'original',
                });
                const mediaId = await uploadWhatsAppOggMedia(wa, clip.buffer);
                const providerMsgId = await sendWhatsAppAudioMessage(wa, fromWa.replace(/\D/g, ''), mediaId);
                await db.from('sms_messages').insert({
                  workspace_id: ownerRow.workspace_id,
                  owner_user_id: ownerRow.user_id,
                  from_phone: wa.displayPhone || wa.phoneNumberId,
                  to_phone: fromWa,
                  contact_phone: fromWa,
                  contact_name: contactName.slice(0, 120),
                  direction: 'outbound',
                  body: encodeWhatsAppRichBody({
                    kind: 'voice_note',
                    clipId: clip.clipId,
                    voiceLabel: clip.voiceLabel,
                    voiceSource: 'agent',
                    originalText: clip.originalText,
                    translatedText: clip.translatedText,
                    detectedLanguage: clip.detectedLanguage,
                    targetLanguage: clip.targetLanguage,
                    durationSec: clip.durationSec,
                  }),
                  status: 'sent',
                  provider: 'whatsapp',
                  provider_message_id: providerMsgId,
                  cost_cents: 0,
                  handled_by_name: runtimeAgent.name,
                });
                res.status(200).json({ ok: true });
                return;
              } catch {
                // Fall back to text reply if voice synthesis fails
              }
            }

            let replyTextToSend = aiReply;
            if (
              detectedCustomerLang &&
              detectedCustomerLang.toLowerCase() !== 'english' &&
              detectedCustomerLang !== 'Unknown'
            ) {
              const tr = await detectAndTranslateWhatsAppText({
                text: aiReply,
                targetLanguage: detectedCustomerLang,
              });
              replyTextToSend = tr.translatedText || aiReply;
            }
            const replyResp = await fetch(
              `https://graph.facebook.com/v21.0/${encodeURIComponent(wa.phoneNumberId)}/messages`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${wa.accessToken}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  messaging_product: 'whatsapp',
                  recipient_type: 'individual',
                  to: fromWa.replace(/\D/g, ''),
                  type: 'text',
                  text: { preview_url: false, body: replyTextToSend },
                }),
                signal: AbortSignal.timeout(8000),
              },
            );
            if (replyResp.ok) {
              await db.from('sms_messages').insert({
                workspace_id: ownerRow.workspace_id,
                owner_user_id: ownerRow.user_id,
                from_phone: wa.displayPhone || wa.phoneNumberId,
                to_phone: fromWa,
                contact_phone: fromWa,
                contact_name: contactName.slice(0, 120),
                direction: 'outbound',
                body:
                  replyTextToSend !== aiReply
                    ? encodeWhatsAppRichBody({
                        kind: 'translated_text',
                        originalText: aiReply,
                        translatedText: replyTextToSend,
                        detectedLanguage: 'English',
                        targetLanguage: detectedCustomerLang,
                      })
                    : replyTextToSend,
                status: 'sent',
                provider: 'whatsapp',
                provider_message_id: `wa-ai-${Date.now()}`,
                cost_cents: 0,
                handled_by_name: runtimeAgent.name,
              });
            }
          }
        }
      }
      res.status(200).json({ ok: true });
    } catch {
      res.status(200).json({ ok: true });
    }
  });

  app.get('/api/auth/status', async (_req, res) => {
    const migrations = await checkSupabaseMigrations();
    res.json({
      supabaseConfigured: migrations.supabaseConfigured,
      migrations,
    });
  });

  app.get('/api/auth/session', requireAuth, async (req: AuthedRequest, res) => {
    const migrations = await checkSupabaseMigrations();
    if (!migrations.schemaReady) {
      res.status(503).json({
        error: migrations.message,
        user: req.user,
        migrations,
        needsMigrations: true,
      });
      return;
    }

    try {
      const admin = getSupabaseAdmin();
      const { data: membershipRows, error: memErr } = await admin
        .from('workspace_members')
        .select('*')
        .eq('user_id', req.user!.uid)
        .limit(1);

      if (memErr) {
        res.status(500).json({ error: memErr.message, migrations });
        return;
      }

      const membership = membershipRows?.[0] || null;
      let workspace: Record<string, unknown> | null = null;
      const portalCtx = extractPortalSlugFromRequest(req);
      const hostCtx = getHostPortalContext(req);
      const fallbackOrigin = getSafeRequestOrigin(req);

      if (membership?.workspace_id) {
        const { data: wsRows } = await admin
          .from('workspaces')
          .select('*')
          .eq('id', membership.workspace_id)
          .limit(1);
        const ws = (wsRows?.[0] as Record<string, unknown> | undefined) || null;
        if (ws) {
          const subdomainCheck = checkWorkspaceSubdomainAccess(req, {
            subdomain_slug: ws.subdomain_slug ? String(ws.subdomain_slug) : '',
          });
          if (!subdomainCheck.allowed) {
            res.status(403).json({
              error: subdomainCheck.message || 'This account cannot be used on this subdomain.',
              code: subdomainCheck.code,
              assignedSlug: subdomainCheck.assignedSlug,
              portalUrl: subdomainCheck.portalUrl,
            });
            return;
          }
          const slug = ws.subdomain_slug ? String(ws.subdomain_slug).trim().toLowerCase() : '';
          workspace = {
            ...ws,
            portal_base_domain: portalCtx.baseDomain,
            portal_url: slug
              ? buildPortalUrl(slug, portalCtx.baseDomain, fallbackOrigin)
              : fallbackOrigin,
          };
        }
      }

      res.json({
        user: req.user,
        membership,
        workspace,
        portalContext: {
          ...portalCtx,
          isTenantSubdomain: Boolean(hostCtx.tenantSlug),
          tenantSlug: hostCtx.tenantSlug,
        },
        needsOnboarding: !membership,
        tenantSubdomainLock: hostCtx.tenantSlug || '',
        migrations,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load Supabase session state.',
        migrations,
      });
    }
  });

  app.post('/api/auth/create-workspace', requireAuth, async (req: AuthedRequest, res) => {
    const hostCtx = getHostPortalContext(req);
    if (hostCtx.tenantSlug) {
      res.status(403).json({
        error:
          'New workspaces cannot be created on this private subdomain. Join with an invite token, or create your own portal at https://app.relaytones.com.',
        code: 'TENANT_SIGNUP_DISABLED',
      });
      return;
    }

    const migrations = await checkSupabaseMigrations();
    if (!migrations.schemaReady) {
      res.status(503).json({
        error: migrations.message,
        migrations,
      });
      return;
    }

    try {
      const body = (req.body || {}) as {
        name?: unknown;
        workspaceName?: unknown;
        brandName?: unknown;
        subdomainSlug?: unknown;
        accentColor?: unknown;
      };
      const rawName = body.brandName ?? body.name ?? body.workspaceName;
      const workspaceName =
        typeof rawName === 'string' && rawName.trim()
          ? rawName.trim().slice(0, 80)
          : `${req.user!.displayName.split(' ')[0] || 'My'}'s Studio`;

      let validatedSlug: string | null = null;
      if (typeof body.subdomainSlug === 'string' && body.subdomainSlug.trim()) {
        const slugCheck = validateSubdomainSlug(body.subdomainSlug);
        if (!slugCheck.ok) {
          res.status(400).json({ error: slugCheck.error || 'Invalid subdomain handle.' });
          return;
        }
        validatedSlug = slugCheck.slug;
      }

      const accentColor = sanitizeAccentColor(body.accentColor);
      const userClient = getSupabaseUserClient(req.accessToken!);

      let rpcRes = await userClient.rpc('create_workspace', {
        workspace_name: workspaceName,
        p_subdomain_slug: validatedSlug,
        p_brand_name: workspaceName,
        p_accent_color: accentColor,
      });

      // Graceful fallback if migration 007 hasn't been applied yet (old 1-arg signature)
      if (
        rpcRes.error &&
        /function public\.create_workspace.*does not exist|Could not find the function/i.test(
          rpcRes.error.message || '',
        )
      ) {
        rpcRes = await userClient.rpc('create_workspace', {
          workspace_name: workspaceName,
        });
      }

      if (rpcRes.error) {
        res.status(400).json({ error: rpcRes.error.message });
        return;
      }

      const baseDomain = getPortalBaseDomain(req);
      const created = (rpcRes.data || {}) as Record<string, unknown>;
      const createdSlug = created.subdomain_slug ? String(created.subdomain_slug) : '';
      const fallbackOrigin = getSafeRequestOrigin(req);

      res.json({
        ok: true,
        workspace: created,
        portalUrl: createdSlug ? buildPortalUrl(createdSlug, baseDomain, fallbackOrigin) : fallbackOrigin,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to create workspace.',
      });
    }
  });

  app.post('/api/auth/accept-invite', requireAuth, async (req: AuthedRequest, res) => {
    const migrations = await checkSupabaseMigrations();
    if (!migrations.schemaReady) {
      res.status(503).json({
        error: migrations.message,
        migrations,
      });
      return;
    }

    try {
      const body = req.body as { token?: unknown; inviteToken?: unknown; inviteId?: unknown };
      const rawToken = body?.token ?? body?.inviteToken ?? body?.inviteId;
      const inviteToken = typeof rawToken === 'string' ? rawToken.trim() : '';
      if (!inviteToken) {
        res.status(400).json({ error: 'Invite token is required.' });
        return;
      }

      const hostCtx = getHostPortalContext(req);
      if (hostCtx.tenantSlug) {
        const admin = getSupabaseAdmin();
        const { data: inviteRows } = await admin
          .from('staff_invites')
          .select('workspace_id,status')
          .eq('token', inviteToken)
          .eq('status', 'pending')
          .limit(1);
        const inviteWorkspaceId = inviteRows?.[0]?.workspace_id
          ? String(inviteRows[0].workspace_id)
          : '';
        if (!inviteWorkspaceId) {
          res.status(403).json({
            error: 'This invite token is invalid or does not belong to this private subdomain.',
          });
          return;
        }
        const { data: wsRows } = await admin
          .from('workspaces')
          .select('subdomain_slug')
          .eq('id', inviteWorkspaceId)
          .limit(1);
        const inviteSlug = String(wsRows?.[0]?.subdomain_slug || '').trim().toLowerCase();
        if (!inviteSlug || inviteSlug !== hostCtx.tenantSlug) {
          res.status(403).json({
            error: 'This invite token does not belong to this private subdomain.',
          });
          return;
        }
      }

      const userClient = getSupabaseUserClient(req.accessToken!);
      const { data, error } = await userClient.rpc('accept_invite', {
        invite_token: inviteToken,
      });

      if (error) {
        res.status(400).json({ error: error.message });
        return;
      }

      res.json({ ok: true, result: data });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to accept invite.',
      });
    }
  });

  function withAsyncTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s.`)), ms);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  async function analyzeVoiceSampleWithGemini(
    safeMime: string,
    effectiveBase64: string,
  ): Promise<{
    transcript: string;
    stylePrompt: string;
    baseVoiceName: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';
    analyzed: boolean;
  }> {
    let transcript = '';
    let stylePrompt = 'Warm, natural, grounded business founder voice with measured pacing';
    let baseVoiceName: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr' = 'Charon';
    let analyzed = false;

    if (!process.env.GEMINI_API_KEY) {
      return { transcript, stylePrompt, baseVoiceName, analyzed };
    }

    try {
      const transcribeResp = await withAsyncTimeout(
        ttsAi.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: {
            parts: [
              { inlineData: { mimeType: safeMime, data: effectiveBase64 } },
              { text: 'Transcribe this voice sample word for word.' },
            ],
          },
        }),
        10_000,
        'Voice sample transcription',
      );
      transcript = (transcribeResp.text || '').trim().slice(0, 1800);
    } catch (err) {
      console.warn(
        'v1beta transcribe skipped, falling back to gemini-4-hydrogen:',
        err instanceof Error ? err.message : err,
      );
    }

    try {
      const analysisResp = await withAsyncTimeout(
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: {
            parts: [
              { inlineData: { mimeType: safeMime, data: effectiveBase64 } },
              {
                text: 'Listen to this audio sample. Transcribe what is said word for word, analyze the speaker vocal timbre, cadence, pitch range, and energy, recommend the closest base voice from Puck, Charon, Kore, Fenrir, Zephyr, and write a concise TTS speaking style instruction.',
              },
            ],
          },
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                transcript: { type: Type.STRING },
                stylePrompt: { type: Type.STRING },
                baseVoiceName: { type: Type.STRING },
              },
              required: ['stylePrompt', 'baseVoiceName'],
            },
          },
        }),
        12_000,
        'Voice sample analysis',
      );
      const parsed = JSON.parse((analysisResp.text || '{}').trim()) as {
        transcript?: string;
        stylePrompt?: string;
        baseVoiceName?: string;
      };
      if (!transcript && parsed.transcript) transcript = parsed.transcript.trim().slice(0, 1800);
      if (parsed.stylePrompt) {
        stylePrompt = parsed.stylePrompt.slice(0, 900);
        analyzed = true;
      }
      if (
        parsed.baseVoiceName &&
        ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(parsed.baseVoiceName)
      ) {
        baseVoiceName = parsed.baseVoiceName as typeof baseVoiceName;
        analyzed = true;
      }
    } catch (err) {
      console.warn('Gemini voice sample analysis fallback:', err);
    }

    return { transcript, stylePrompt, baseVoiceName, analyzed };
  }

  async function registerClonedVoiceWithActiveProvider(params: {
    audioBuffer: Buffer<ArrayBuffer>;
    safeMime: string;
    uploadFileName: string;
    voiceName: string;
    transcript?: string;
  }): Promise<{
    voiceProvider: string;
    voiceId: string;
    cloned: boolean;
    warning?: string;
  }> {
    const { audioBuffer, safeMime, uploadFileName, voiceName, transcript } = params;
    const status = getProviderStatus();
    const hasFish = Boolean(process.env.FISH_AUDIO_API_KEY);
    const hasCartesia = Boolean(process.env.CARTESIA_API_KEY);
    const hasSelfHosted = Boolean(process.env.SELF_HOSTED_TTS_URL);
    const preferredVoice = (process.env.VOICE_CLONE_PROVIDER || '').toLowerCase();

    const cloneOrder: Array<'fish-audio' | 'cartesia' | 'self-hosted'> = [];
    const pushIfAvailable = (provider: 'fish-audio' | 'cartesia' | 'self-hosted') => {
      if (cloneOrder.includes(provider)) return;
      if (provider === 'fish-audio' && hasFish) cloneOrder.push(provider);
      if (provider === 'cartesia' && hasCartesia) cloneOrder.push(provider);
      if (provider === 'self-hosted' && hasSelfHosted) cloneOrder.push(provider);
    };

    if (
      preferredVoice === 'fish-audio' ||
      preferredVoice === 'cartesia' ||
      preferredVoice === 'self-hosted'
    ) {
      pushIfAvailable(preferredVoice);
    }
    if (
      status.activeVoiceProvider === 'fish-audio' ||
      status.activeVoiceProvider === 'cartesia' ||
      status.activeVoiceProvider === 'self-hosted'
    ) {
      pushIfAvailable(status.activeVoiceProvider);
    }
    pushIfAvailable('fish-audio');
    pushIfAvailable('cartesia');
    pushIfAvailable('self-hosted');

    if (cloneOrder.length === 0) {
      return {
        voiceProvider: 'gemini-voice-design',
        voiceId: `gemini-${crypto.randomBytes(4).toString('hex')}`,
        cloned: false,
        warning:
          'No voice cloning engine (Fish Audio, Cartesia, or self-hosted TTS worker) is configured on this server yet, so calls will use a preset voice matched to your sample instead of your exact cloned voice.',
      };
    }

    const errors: string[] = [];
    for (const provider of cloneOrder) {
      try {
        if (provider === 'fish-audio') {
          const form = new FormData();
          form.append('title', voiceName);
          form.append('type', 'tts');
          form.append('train_mode', 'fast');
          form.append('visibility', 'private');
          form.append('voices', new Blob([audioBuffer], { type: safeMime }), uploadFileName);
          if (transcript) form.append('texts', transcript);

          const cloneResp = await fetch('https://api.fish.audio/model', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${stripWrappingQuotes(process.env.FISH_AUDIO_API_KEY!)}`,
            },
            body: form,
            signal: AbortSignal.timeout(30_000),
          });
          if (!cloneResp.ok) {
            const errMsg = await cloneResp.text();
            throw new Error(`Fish Audio cloning error: ${errMsg}`);
          }
          const cloneJson = (await cloneResp.json()) as { _id?: string; id?: string };
          const returnedId = cloneJson._id || cloneJson.id || '';
          if (!returnedId) {
            throw new Error('Fish Audio did not return a cloned voice ID.');
          }
          return { voiceProvider: 'fish-audio', voiceId: returnedId, cloned: true };
        }

        if (provider === 'cartesia') {
          const form = new FormData();
          form.append('name', voiceName);
          form.append('language', 'en');
          form.append('mode', 'similarity');
          form.append('clip', new Blob([audioBuffer], { type: safeMime }), uploadFileName);

          const cloneResp = await fetch('https://api.cartesia.ai/voices/clone', {
            method: 'POST',
            headers: {
              'X-API-Key': stripWrappingQuotes(process.env.CARTESIA_API_KEY!),
              'Cartesia-Version': '2024-11-13',
            },
            body: form,
            signal: AbortSignal.timeout(30_000),
          });
          if (!cloneResp.ok) {
            const errMsg = await cloneResp.text();
            throw new Error(`Cartesia cloning error: ${errMsg}`);
          }
          const cloneJson = (await cloneResp.json()) as { id?: string };
          if (!cloneJson.id) {
            throw new Error('Cartesia did not return a cloned voice ID.');
          }
          return { voiceProvider: 'cartesia', voiceId: cloneJson.id, cloned: true };
        }

        const urlCheck = validateOutboundWorkerUrl(
          process.env.SELF_HOSTED_TTS_URL!,
          ['https:', 'http:'],
        );
        if (!urlCheck.ok) {
          throw new Error(urlCheck.error || 'Self-hosted TTS URL is not allowed.');
        }
        const targetUrl = new URL('/clone', urlCheck.url).toString();
        const form = new FormData();
        form.append('name', voiceName);
        form.append('audio', new Blob([audioBuffer], { type: safeMime }), uploadFileName);
        const cloneResp = await fetch(targetUrl, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(30_000),
        });
        if (!cloneResp.ok) {
          const errMsg = await cloneResp.text();
          throw new Error(`Self-hosted TTS cloning error: ${errMsg}`);
        }
        const cloneJson = (await cloneResp.json()) as { voice_id?: string };
        if (!cloneJson.voice_id) {
          throw new Error('Self-hosted TTS worker did not return a cloned voice ID.');
        }
        return { voiceProvider: 'self-hosted', voiceId: cloneJson.voice_id, cloned: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : `${provider} cloning failed.`;
        errors.push(message);
        console.warn(`Voice clone attempt failed on ${provider}:`, message);
      }
    }

    throw new Error(errors.join(' | ') || 'Voice cloning failed on Fish Audio and Cartesia.');
  }

  registerSupabaseDataRoutes(app, requireAuth, {
    transcribeAudioWithFallback,
    analyzeVoiceSampleWithGemini,
    registerClonedVoiceWithActiveProvider,
  });

  async function buildConfigStatusPayload(
    req: Request,
    requestedProvider?: TelephonyCarrier | null,
  ) {
    const baseUrl = getBaseUrl(req);
    await resolveTelnyxConnectionId(baseUrl);
    const status = getProviderStatus(baseUrl, requestedProvider);
    const probe = await probePublicWebhookUrl(baseUrl);
    return {
      ...status,
      publicWebhookReachable: probe.reachable,
      publicWebhookMessage: probe.message,
      publicWebhookSplitHost: false,
      publicWebhookSplitMessage: '',
    };
  }

  app.get('/api/config/status', requireAuth, async (req, res) => {
    const requested = normalizeTelephonyProviderChoice(req.query.telephonyProvider);
    res.json(await buildConfigStatusPayload(req, requested));
  });

  app.post(
    '/api/config/telephony-provider',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      const requested = normalizeTelephonyProviderChoice((req.body as { provider?: unknown })?.provider);
      if (requested && requested !== 'signalwire') {
        res.status(400).json({ error: 'Only Call Server is supported for phone numbers and calling.' });
        return;
      }
      const provider: TelephonyCarrier = 'signalwire';
      selectedTelephonyOverride = provider;
      if (req.workspace?.id && isSupabaseServerConfigured()) {
        await getSupabaseAdmin()
          .from('workspaces')
          .update({ telephony_provider: provider, updated_at: new Date().toISOString() })
          .eq('id', req.workspace.id);
      }
      res.json(await buildConfigStatusPayload(req, provider));
    },
  );

  app.post(
    '/api/config/telnyx/auto-setup',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req, res) => {
    const apiKey = (process.env.TELNYX_API_KEY || '').trim();
    const fromNumber = (process.env.TELNYX_FROM_NUMBER || '').trim();
    if (!apiKey || !fromNumber) {
      const missing: string[] = [];
      if (!apiKey) missing.push('TELNYX_API_KEY');
      if (!fromNumber) missing.push('TELNYX_FROM_NUMBER');
      res.status(422).json({
        error: `Add ${missing.join(' and ')} in Settings > Secrets first.`,
      });
      return;
    }

    const baseUrl = getBaseUrl(req);
    const resolved = await resolveTelnyxConnectionId(baseUrl, true);
    let finalConnectionId = resolved.connectionId;
    let finalAppName = resolved.appName;

    if (!finalConnectionId) {
      if (!baseUrl.startsWith('https://') || baseUrl.includes('localhost') || baseUrl.includes('127.')) {
        res.status(422).json({
          error:
            'Call Server 1 requires a public HTTPS webhook URL to register a voice application. Publish the app or set PUBLIC_BASE_URL first.',
        });
        return;
      }
      const createResp = await fetch('https://api.telnyx.com/v2/call_control_applications', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          application_name: 'RelayTone Voice',
          webhook_event_url: `${baseUrl}/api/webhooks/telnyx/call`,
          webhook_api_version: '2',
          active: true,
        }),
      });
      if (!createResp.ok) {
        const errText = await createResp.text();
        res.status(422).json({ error: `Could not create Call Server 1 Voice App: ${errText}` });
        return;
      }
      const created = (await createResp.json()) as {
        data?: { id?: string; application_name?: string };
      };
      finalConnectionId = created.data?.id || '';
      finalAppName = created.data?.application_name || 'RelayTone Voice';
      if (!finalConnectionId) {
        res.status(502).json({ error: 'Call Server 1 created the Voice App but did not return an ID.' });
        return;
      }
    }

    let numberLinked = Boolean(
      resolved.phoneNumberAssignedConnectionId &&
        resolved.phoneNumberAssignedConnectionId === finalConnectionId,
    );
    if (resolved.phoneNumberId && !numberLinked) {
      const linkResp = await fetch(
        `https://api.telnyx.com/v2/phone_numbers/${encodeURIComponent(resolved.phoneNumberId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ connection_id: finalConnectionId }),
        },
      );
      if (linkResp.ok) {
        numberLinked = true;
      }
    }

    cachedTelnyxConnection = {
      connectionId: finalConnectionId,
      source: 'auto',
      appName: finalAppName,
      outboundProfileId: resolved.outboundProfileId || '',
      phoneNumberId: resolved.phoneNumberId,
      phoneNumberAssignedConnectionId: numberLinked
        ? finalConnectionId
        : resolved.phoneNumberAssignedConnectionId,
      callControlAppCount: Math.max(1, resolved.callControlAppCount),
      errorMessage: '',
      checkedAt: Date.now(),
    };

    let assignedOutboundProfileId = resolved.outboundProfileId || '';
    if (!assignedOutboundProfileId) {
      const profileAttach = await assignTelnyxOutboundVoiceProfile(
        apiKey,
        finalConnectionId,
        undefined,
        baseUrl,
      );
      if (profileAttach.ok) {
        assignedOutboundProfileId = profileAttach.profileId;
      }
    }

    selectedTelephonyOverride = 'telnyx';

    res.json({
      ok: true,
      connectionId: finalConnectionId,
      appName: finalAppName,
      outboundProfileId: assignedOutboundProfileId,
      numberLinked,
      ...(await buildConfigStatusPayload(req, 'telnyx')),
    });
  });

  app.post(
    '/api/config/telnyx/outbound-profile',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req, res) => {
    const apiKey = (process.env.TELNYX_API_KEY || '').trim();
    if (!apiKey) {
      res.status(422).json({ error: 'Call Server 1 credentials are not configured.' });
      return;
    }
    const baseUrl = getBaseUrl(req);
    const resolved = await resolveTelnyxConnectionId(baseUrl, true);
    const connectionId = resolved.connectionId;
    if (!connectionId) {
      res.status(422).json({
        error: 'No Call Server 1 Voice App ID found yet. Link the Voice App first.',
      });
      return;
    }
    const rawProfileId =
      typeof (req.body as { profileId?: unknown })?.profileId === 'string'
        ? ((req.body as { profileId?: string }).profileId || '').trim()
        : '';
    if (rawProfileId && !/^[A-Za-z0-9_-]{3,80}$/.test(rawProfileId)) {
      res.status(400).json({ error: 'Enter a valid numeric or UUID Outbound Profile ID.' });
      return;
    }
    const attach = await assignTelnyxOutboundVoiceProfile(
      apiKey,
      connectionId,
      rawProfileId || undefined,
      baseUrl,
    );
    if (!attach.ok) {
      res.status(422).json({ error: attach.error || 'Could not attach Outbound Voice Profile.' });
      return;
    }
    res.json({
      ok: true,
      outboundProfileId: attach.profileId,
      ...(await buildConfigStatusPayload(req, 'telnyx')),
    });
  });

  app.post('/api/config/signalwire/verify', requireAuth, async (_req, res) => {
    const sw = getSignalWireConfig();
    if (!sw.projectId || !sw.apiToken || !sw.spaceHost) {
      res.status(422).json({
        ok: false,
        error: `Call Server 3 is missing required credentials (${sw.missing.join(', ')}).`,
      });
      return;
    }
    if (sw.invalidSpaceHost || sw.isPersonalAccessToken || sw.invalidProjectIdFormat) {
      const diag = await diagnoseSignalWireAuthError(sw, 'Unauthorized', 'voice');
      res.status(422).json({ ok: false, error: diag });
      return;
    }
    const authHeader = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;
    try {
      const acctResp = await fetch(
        `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}.json`,
        {
          headers: { Authorization: authHeader },
          signal: AbortSignal.timeout(6000),
        },
      );
      if (!acctResp.ok) {
        const rawErr = await acctResp.text();
        const diag =
          acctResp.status === 401 || acctResp.status === 403 || /unauthorized/i.test(rawErr)
            ? await diagnoseSignalWireAuthError(sw, rawErr, 'voice')
            : `Call Server 3 error (${acctResp.status}): ${rawErr}`;
        res.status(422).json({ ok: false, error: diag });
        return;
      }
      const acctJson = (await acctResp.json().catch(() => ({}))) as {
        friendly_name?: string;
        status?: string;
      };
      const callsResp = await fetch(
        `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/Calls.json?PageSize=1`,
        {
          headers: { Authorization: authHeader },
          signal: AbortSignal.timeout(6000),
        },
      );
      if (!callsResp.ok) {
        const rawErr = await callsResp.text();
        const diag =
          callsResp.status === 401 || callsResp.status === 403 || /unauthorized/i.test(rawErr)
            ? await diagnoseSignalWireAuthError(sw, rawErr, 'voice')
            : `Call Server 3 calling check error (${callsResp.status}): ${rawErr}`;
        res.status(422).json({ ok: false, error: diag });
        return;
      }
      res.json({
        ok: true,
        spaceHost: sw.spaceHost,
        friendlyName: acctJson.friendly_name || sw.spaceHost,
        status: acctJson.status || 'active',
        message: `Connected to Call Server 3 (${acctJson.friendly_name || sw.spaceHost}) with calling access verified.`,
      });
    } catch (err) {
      res.status(422).json({
        ok: false,
        error: `Could not reach Call Server 3 (${sw.spaceHost}): ${err instanceof Error ? err.message : 'network error'}`,
      });
    }
  });

  app.post('/api/config/rvc/verify', requireAuth, async (_req, res) => {
    const rvc = getRvcConfig();
    if (!rvc.configured) {
      res.status(422).json({
        ok: false,
        error: rvc.error || 'RVC_WS_URL is not configured in Secrets.',
      });
      return;
    }

    const result = await new Promise<{ ok: boolean; message?: string; error?: string }>((resolve) => {
      let settled = false;
      const done = (payload: { ok: boolean; message?: string; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          probeWs.close();
        } catch {
          // ignore
        }
        resolve(payload);
      };

      const probeWs = new WebSocket(
        rvc.wsUrl,
        rvc.apiKey ? { headers: { Authorization: `Bearer ${rvc.apiKey}` } } : undefined,
      );

      const timeout = setTimeout(() => {
        done({
          ok: false,
          error: `Timed out connecting to RVC WebSocket at ${rvc.wsUrl}. Make sure your GPU pod/service is running.`,
        });
      }, 5000);

      probeWs.on('open', () => {
        try {
          probeWs.send(JSON.stringify({ type: 'ping' }));
        } catch {
          // ignore
        }
        setTimeout(() => {
          done({
            ok: true,
            message: `Connected to RVC WebSocket worker (${new URL(rvc.wsUrl).host}).`,
          });
        }, 250);
      });

      probeWs.on('message', (data) => {
        try {
          const parsed = JSON.parse(data.toString()) as { type?: string; model?: string; message?: string };
          if (parsed.type === 'pong' || parsed.type === 'ready') {
            done({
              ok: true,
              message: `Connected to RVC worker (${parsed.model || new URL(rvc.wsUrl).host}).`,
            });
          } else if (parsed.type === 'error') {
            done({
              ok: false,
              error: parsed.message || 'RVC worker rejected the test handshake.',
            });
          }
        } catch {
          // ignore binary/non-json frames during handshake
        }
      });

      probeWs.on('error', (err) => {
        done({
          ok: false,
          error: `Could not connect to RVC WebSocket: ${err.message}`,
        });
      });

      probeWs.on('close', (code, reason) => {
        if (!settled) {
          done({
            ok: false,
            error: `RVC WebSocket closed during test (code ${code}${reason ? `: ${reason.toString()}` : ''}).`,
          });
        }
      });
    });

    if (!result.ok) {
      res.status(422).json(result);
      return;
    }
    res.json(result);
  });

  app.post('/api/config/deepgram/verify', requireAuth, async (_req, res) => {
    const dgKey = getDeepgramApiKey();
    if (!dgKey) {
      res.status(422).json({
        ok: false,
        error: 'DEEPGRAM_API_KEY is not set in Settings → Secrets.',
      });
      return;
    }
    try {
      const resp = await fetch('https://api.deepgram.com/v1/projects', {
        headers: { Authorization: `Token ${dgKey}` },
        signal: AbortSignal.timeout(6000),
      });
      if (resp.status === 401 || resp.status === 403) {
        res.status(422).json({
          ok: false,
          error: 'Deepgram rejected this API key (401/403). Check DEEPGRAM_API_KEY in Settings → Secrets.',
        });
        return;
      }
      if (!resp.ok) {
        const rawErr = await resp.text().catch(() => '');
        res.status(422).json({
          ok: false,
          error: `Deepgram check failed (${resp.status}): ${rawErr || 'Unexpected error'}`,
        });
        return;
      }
      const data = (await resp.json().catch(() => ({}))) as {
        projects?: Array<{ name?: string; project_id?: string }>;
      };
      const firstProject = data.projects?.[0]?.name;
      const fluxReady = await new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          resolve(ok);
        };
        try {
          const probe = new WebSocket(
            'wss://api.deepgram.com/v2/listen?model=flux-general-en&encoding=linear16&sample_rate=16000',
            { headers: { Authorization: `Token ${dgKey}` } },
          );
          const timer = setTimeout(() => {
            try {
              probe.close();
            } catch {
              // ignore
            }
            done(false);
          }, 2000);
          probe.on('open', () => {
            clearTimeout(timer);
            try {
              probe.close();
            } catch {
              // ignore
            }
            done(true);
          });
          probe.on('error', () => {
            clearTimeout(timer);
            done(false);
          });
          probe.on('close', () => {
            clearTimeout(timer);
            done(false);
          });
        } catch {
          done(false);
        }
      });
      res.json({
        ok: true,
        fluxAvailable: fluxReady,
        message: fluxReady
          ? firstProject
            ? `Connected to Deepgram (${firstProject}) — Flux Conversational + Nova-3 streaming STT ready.`
            : 'Connected to Deepgram — Flux Conversational + Nova-3 streaming STT ready.'
          : firstProject
            ? `Connected to Deepgram (${firstProject}) — Nova-3 streaming STT (~150ms) ready.`
            : 'Connected to Deepgram — Nova-3 streaming STT (~150ms) ready.',
      });
    } catch (err) {
      res.status(422).json({
        ok: false,
        error: `Could not reach Deepgram: ${err instanceof Error ? err.message : 'network error'}`,
      });
    }
  });

  app.get('/api/audio/:clipId', async (req, res) => {
    const cleanId = req.params.clipId.replace(/\.(wav|mp3)$/i, '');
    if (!/^[a-f0-9]{16,40}$/.test(cleanId)) {
      res.status(400).json({ error: 'Invalid clip identifier.' });
      return;
    }
    let clip = clipStore.get(cleanId);
    if (!clip && typeof req.query.t === 'string' && req.query.t) {
      const meta = verifySignedClipMeta(req.query.t);
      if (meta) {
        try {
          const regenerated = await synthesizeVoiceClip({
            text: meta.text,
            voiceProvider: meta.voiceProvider,
            voiceId: meta.voiceId,
            stylePrompt: meta.stylePrompt,
            baseVoiceName: meta.baseVoiceName,
          });
          const hydrated = {
            buffer: regenerated.buffer,
            mimeType: regenerated.mimeType,
            mulawBuffer: regenerated.mulawBuffer,
            createdAt: Date.now(),
          };
          clipStore.set(cleanId, hydrated);
          clip = hydrated;
        } catch (err) {
          console.warn('Cross-instance clip hydration failed:', err instanceof Error ? err.message : err);
        }
      }
    }
    if (!clip) {
      res.status(404).json({ error: 'Audio clip expired or not found.' });
      return;
    }
    let payloadBuffer = clip.buffer;
    let payloadMime = clip.mimeType;
    if (req.query.tel === '1' && clip.mimeType === 'audio/wav') {
      const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
      if (mulaw.length > 0) {
        payloadBuffer = mulawBufferToWav(mulaw);
        payloadMime = 'audio/wav';
      }
    }
    res.setHeader('Content-Type', payloadMime);
    res.setHeader('Content-Length', String(payloadBuffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.send(payloadBuffer);
  });

  app.all('/api/twilio/stream-twiml/:clipOrCall', (req, res) => {
    const rawParam = String(req.params.clipOrCall || 'live').replace(/\.(wav|mp3)$/i, '');
    const bodyParams = (req.body || {}) as Record<string, string>;
    const callSid = String(
      bodyParams.CallSid ||
        bodyParams.call_sid ||
        req.query.CallSid ||
        req.query.call_sid ||
        (rawParam.startsWith('CA') || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(rawParam) ? rawParam : ''),
    );
    const openingClipId = /^[a-f0-9]{16,40}$/.test(rawParam) ? rawParam : '';
    const openingMetaToken = typeof req.query.t === 'string' ? req.query.t : '';
    const baseUrl = getBaseUrl(req);
    const wsBase = baseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');

    let rec = callSid ? liveCallStore.get(callSid) : undefined;
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || rec?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, lamlCarrier, baseUrl);
    if (!sigCheck.ok) {
      res.status(401).type('text/xml').send('<Response><Reject/></Response>');
      return;
    }
    if (rec && (rec.declined || rec.status === 'completed' || rec.status === 'failed')) {
      res.status(200).type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      return;
    }
    const carrierSuffix = lamlCarrier === 'signalwire' ? '?carrier=signalwire' : '';

    if (callSid) {
      let shouldBroadcastActive = false;
      if (rec) {
        // Outbound calls only fetch stream-twiml AFTER recipient answers (SIP 200 OK).
        // Inbound calls only reach stream-twiml after user Answer or AI auto-answer.
        if (rec.direction === 'outbound' || rec.answeredAt || rec.status === 'active') {
          const wasNotAnswered = !rec.answeredAt;
          markCallAnswered(rec);
          if (wasNotAnswered) {
            shouldBroadcastActive = true;
          }
        }
        rec.twimlStarted = true;
        rec.updatedAt = Date.now();
      } else {
        pruneLiveCalls();
        const now = Date.now();
        rec = {
          status: 'active',
          provider: lamlCarrier,
          direction: 'outbound',
          fromPhone:
            lamlCarrier === 'signalwire'
              ? getSignalWireConfig().fromNumber
              : process.env.TWILIO_FROM_NUMBER || '',
          toPhone: '',
          pendingClipIds: [],
          answeredAt: now,
          twimlStarted: true,
          updatedAt: now,
        };
        liveCallStore.set(callSid, rec);
        shouldBroadcastActive = true;
      }
      if (shouldBroadcastActive && rec.answeredAt) {
        void persistCallStatusToDb(callSid, 'active');
        startCallBillingMeter(callSid);
        broadcastCallStatus(
          {
            providerCallId: callSid,
            status: 'active',
            rawStatus: 'stream-connected',
            answeredAt: rec.answeredAt,
            provider: lamlCarrier,
          },
          rec?.workspaceId,
          rec?.ownerUserId,
        );
      }
      notifyTwilioLinked(callSid);
      notifyEngineNotice(callSid, '');
    }

    const pendingDtmf = consumePendingDtmf(rec);
    const dtmfTag = pendingDtmf ? `<Play digits="${escapeXml(pendingDtmf)}"/>` : '';
    const streamToken = signMediaStreamToken(callSid || 'live', lamlCarrier);

    const paramsXml = [
      callSid ? `<Parameter name="callSid" value="${escapeXml(callSid)}" />` : '',
      openingClipId ? `<Parameter name="openingClipId" value="${escapeXml(openingClipId)}" />` : '',
      openingMetaToken && openingMetaToken.length <= 450
        ? `<Parameter name="openingMetaToken" value="${escapeXml(openingMetaToken)}" />`
        : '',
      `<Parameter name="carrier" value="${lamlCarrier}" />`,
      `<Parameter name="streamToken" value="${escapeXml(streamToken)}" />`,
      '<Parameter name="streamMode" value="bidirectional" />',
    ]
      .filter(Boolean)
      .join('');

    const loopRedirect = callSid
      ? `<Pause length="1"/><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/call-loop/${encodeURIComponent(callSid)}${carrierSuffix}`)}</Redirect>`
      : '<Pause length="30"/>';

    const streamAttrs =
      lamlCarrier === 'signalwire'
        ? `url="${escapeXml(`${wsBase}/api/twilio/media-stream?token=${encodeURIComponent(streamToken)}`)}" codec="PCMU@8000h" statusCallback="${escapeXml(`${baseUrl}/api/twilio/stream-status?carrier=signalwire`)}" statusCallbackMethod="POST"`
        : `url="${escapeXml(`${wsBase}/api/twilio/media-stream?token=${encodeURIComponent(streamToken)}`)}" statusCallback="${escapeXml(`${baseUrl}/api/twilio/stream-status`)}" statusCallbackMethod="POST"`;

    res
      .status(200)
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response>${dtmfTag}<Connect><Stream ${streamAttrs}>${paramsXml}</Stream></Connect>${loopRedirect}</Response>`,
      );
  });

  app.all('/api/twilio/stream-status', (req, res) => {
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, StreamSid, StreamEvent, StreamErrorCode, StreamError } = params;
    const baseUrl = getBaseUrl(req);
    const rec = CallSid ? liveCallStore.get(CallSid) : undefined;
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || rec?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, lamlCarrier, baseUrl);
    if (!sigCheck.ok) {
      res.status(401).type('text/xml').send('<Response></Response>');
      return;
    }
    if (StreamEvent === 'stream-error' || StreamErrorCode || StreamError) {
      console.warn(
        `[Twilio Stream] event=${StreamEvent || 'unknown'} call=${CallSid || ''} code=${StreamErrorCode || ''} error=${StreamError || ''}`,
      );
      if (CallSid) {
        const trackedStream = twilioLiveStreams.get(CallSid);
        if (!StreamSid || trackedStream?.streamSid === StreamSid) {
          twilioLiveStreams.delete(CallSid);
        }
        const browserSession = browserLiveSessions.get(CallSid);
        if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
          browserSession.ws.send(
            JSON.stringify({
              type: 'engine_notice',
              message: `Media stream switched to call-loop fallback (${StreamErrorCode || 'WS reset'}) — your speech still delivers.`,
            }),
          );
        }
      }
    }
    res.status(200).type('text/xml').send('<Response></Response>');
  });

  app.all('/api/twilio/twiml/:clipId', (req, res) => {
    const cleanId = req.params.clipId.replace(/\.(wav|mp3)$/i, '');
    const callSid = String((req.body as Record<string, string>)?.CallSid || req.query.CallSid || '');
    const baseUrl = getBaseUrl(req);
    const existing = callSid ? liveCallStore.get(callSid) : undefined;
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || existing?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, lamlCarrier, baseUrl);
    if (!sigCheck.ok) {
      res.status(401).type('text/xml').send('<Response><Reject/></Response>');
      return;
    }
    if (existing && (existing.declined || existing.status === 'completed' || existing.status === 'failed')) {
      res.status(200).type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      return;
    }
    const carrierSuffix = lamlCarrier === 'signalwire' ? '?carrier=signalwire' : '';

    if (callSid) {
      if (existing) {
        if (canAdvanceCallStatus(existing.status, 'active')) existing.status = 'active';
        existing.twimlStarted = true;
        existing.updatedAt = Date.now();
      } else {
        pruneLiveCalls();
        liveCallStore.set(callSid, {
          status: 'active',
          provider: lamlCarrier,
          direction: 'outbound',
          fromPhone:
            lamlCarrier === 'signalwire'
              ? getSignalWireConfig().fromNumber
              : process.env.TWILIO_FROM_NUMBER || '',
          toPhone: '',
          pendingClipIds: [],
          twimlStarted: true,
          updatedAt: Date.now(),
        });
      }
      notifyTwilioLinked(callSid);
    }
    const loopRedirect = callSid
      ? `<Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(callSid)}${carrierSuffix}`)}</Redirect>`
      : '<Pause length="30"/>';

    if (cleanId === 'live') {
      res
        .status(200)
        .type('text/xml')
        .send(`<?xml version="1.0" encoding="UTF-8"?><Response>${loopRedirect}</Response>`);
      return;
    }
    if (!/^[a-f0-9]{16,40}$/.test(cleanId)) {
      res.status(400).type('text/xml').send('<Response><Say>Invalid audio reference.</Say></Response>');
      return;
    }
    const metaToken = typeof req.query.t === 'string' ? req.query.t : '';
    const clip = clipStore.get(cleanId);
    const playTags: string[] = [
      `<Play>${escapeXml(buildAudioUrl(baseUrl, cleanId, clip?.mimeType || 'audio/wav', metaToken || undefined))}</Play>`,
    ];
    if (typeof req.query.q === 'string' && req.query.q) {
      for (const item of req.query.q.split(',').slice(0, 4)) {
        const colonIdx = item.indexOf(':');
        const extraId = (colonIdx >= 0 ? item.slice(0, colonIdx) : item).replace(/\.(wav|mp3)$/i, '');
        const extraTok = colonIdx >= 0 ? item.slice(colonIdx + 1) : '';
        if (/^[a-f0-9]{16,40}$/.test(extraId)) {
          const extraClip = clipStore.get(extraId);
          playTags.push(
            `<Play>${escapeXml(buildAudioUrl(baseUrl, extraId, extraClip?.mimeType || 'audio/wav', extraTok || undefined))}</Play>`,
          );
        }
      }
    }
    res
      .status(200)
      .type('text/xml')
      .send(`<?xml version="1.0" encoding="UTF-8"?><Response>${playTags.join('')}${loopRedirect}</Response>`);
  });

  app.all('/api/twilio/call-loop/:callSid', (req, res) => {
    const callSid = req.params.callSid;
    const rec = liveCallStore.get(callSid);
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || rec?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    const carrierSuffix = lamlCarrier === 'signalwire' ? '?carrier=signalwire' : '';
    const rawCallStatus = String(
      (req.body as Record<string, string>)?.CallStatus || req.query.CallStatus || '',
    ).toLowerCase();
    const isTerminalCarrierStatus = ['completed', 'canceled', 'failed', 'busy', 'no-answer'].includes(rawCallStatus);
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, lamlCarrier, baseUrl);
    if (!sigCheck.ok) {
      res.status(401).type('text/xml').send('<Response><Reject/></Response>');
      return;
    }
    if (rec?.declined || rec?.status === 'completed' || rec?.status === 'failed' || isTerminalCarrierStatus) {
      clearPendingRetry(rec);
      res.status(200).type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      return;
    }
    if (rec) rec.twimlStarted = true;
    notifyTwilioLinked(callSid);
    const streamUrl = escapeXml(`${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(callSid)}${carrierSuffix}`);
    const pendingDtmf = consumePendingDtmf(rec);
    const dtmfTag = pendingDtmf ? `<Play digits="${escapeXml(pendingDtmf)}"/>` : '';
    const playTags: string[] = [];
    if (rec) {
      while (rec.pendingClipIds.length > 0 && playTags.length < 5) {
        const nextClip = shiftPendingClip(rec);
        if (!nextClip) break;
        const clip = clipStore.get(nextClip.clipId);
        const audioUrl = escapeXml(
          buildAudioUrl(baseUrl, nextClip.clipId, clip?.mimeType || 'audio/wav', nextClip.metaToken),
        );
        playTags.push(`<Play>${audioUrl}</Play>`);
      }
    }
    if (pendingDtmf || playTags.length > 0) {
      notifyEngineNotice(callSid, '');
    }
    res
      .status(200)
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response>${dtmfTag}${playTags.join('')}<Redirect method="POST">${streamUrl}</Redirect></Response>`,
      );
  });

  app.all('/api/twilio/dtmf', (req, res) => {
    const callSid = String((req.body as Record<string, string>)?.CallSid || req.query.CallSid || '');
    const rec = callSid ? liveCallStore.get(callSid) : undefined;
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || rec?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    const carrierSuffix = lamlCarrier === 'signalwire' ? '?carrier=signalwire' : '';
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, lamlCarrier, baseUrl);
    if (!sigCheck.ok) {
      res.status(401).type('text/xml').send('<Response><Reject/></Response>');
      return;
    }
    if (rec?.declined || rec?.status === 'completed' || rec?.status === 'failed') {
      res.status(200).type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      return;
    }
    if (rec) rec.twimlStarted = true;
    const rawDigits = String((req.body as Record<string, string>)?.digits || req.query.digits || '');
    const cleanDigits = sanitizeDtmfDigits(rawDigits);
    const streamRedirect = callSid
      ? `<Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(callSid)}${carrierSuffix}`)}</Redirect>`
      : '<Pause length="30"/>';
    const dtmfPlay = cleanDigits ? `<Play digits="${escapeXml(cleanDigits)}"/>` : '';
    res
      .status(200)
      .type('text/xml')
      .send(`<?xml version="1.0" encoding="UTF-8"?><Response>${dtmfPlay}${streamRedirect}</Response>`);
  });

  async function resolveInboundAutoAnswerAgent(
    rec: LiveCallRecord,
  ): Promise<{
    agent: SanitizedAgentRuntimeConfig;
    routingMode: 'instant' | 'fallback_ring';
    fallbackRingSec: number;
  } | null> {
    if (rec.inboundAgentChecked) {
      return rec.inboundAgentCandidate || null;
    }
    rec.inboundAgentChecked = true;
    rec.inboundAgentCandidate = null;
    if (!rec.workspaceId || !rec.ownerUserId || !isSupabaseServerConfigured()) {
      return null;
    }
    try {
      const db = getSupabaseServiceClient() || getSupabaseAdmin();
      const { data: row } = await db
        .from('user_agent_settings')
        .select('agents, safety')
        .eq('workspace_id', rec.workspaceId)
        .eq('user_id', rec.ownerUserId)
        .maybeSingle();
      if (!row || !Array.isArray(row.agents)) return null;

      // Global master kill-switch: never auto-answer incoming calls unless explicitly turned ON by this user
      const safetyObj =
        row.safety && typeof row.safety === 'object' ? (row.safety as Record<string, unknown>) : null;
      if (!safetyObj || safetyObj.autoAnswerEnabled !== true) {
        return null;
      }

      const normalizeDigits = (val: unknown) =>
        typeof val === 'string' ? val.replace(/\D/g, '').slice(-10) : '';
      const targetDigits = normalizeDigits(rec.toPhone);
      const announceAi = Boolean(safetyObj.announceAi !== false);

      const candidates = (row.agents as Record<string, unknown>[]).filter((a) => {
        if (!a || typeof a !== 'object' || !a.active) return false;
        const mode = typeof a.inboundRoutingMode === 'string' ? a.inboundRoutingMode : 'off';
        return mode === 'instant' || mode === 'fallback_ring';
      });
      if (candidates.length === 0) return null;

      const matched =
        candidates.find((a) => targetDigits && normalizeDigits(a.phoneNumber) === targetDigits) ||
        candidates.find((a) => {
          const p = typeof a.phoneNumber === 'string' ? a.phoneNumber.trim().toLowerCase() : '';
          return !p || p === 'unassigned line';
        }) ||
        candidates[0];

      if (!matched) return null;
      const sched = evaluateAgentSchedule(matched as Record<string, unknown>);
      if (!sched.shouldAutoAnswer) return null;

      const sanitized = sanitizeAgentRuntimeConfig({
        ...matched,
        greeting: sched.effectiveGreeting,
        announceAi,
      });
      if (!sanitized) return null;

      const routingMode: 'instant' | 'fallback_ring' =
        matched.inboundRoutingMode === 'instant' ? 'instant' : 'fallback_ring';
      const rawSec = Number(matched.inboundFallbackRingSec);
      const fallbackRingSec = Number.isFinite(rawSec) ? Math.max(5, Math.min(45, Math.round(rawSec))) : 15;

      rec.inboundAgentCandidate = { agent: sanitized, routingMode, fallbackRingSec };
      return rec.inboundAgentCandidate;
    } catch {
      return null;
    }
  }

  app.all('/api/twilio/inbound-wait/:callSid', async (req, res) => {
    const callSid = req.params.callSid;
    const rec = liveCallStore.get(callSid);
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || rec?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    const carrierSuffix = lamlCarrier === 'signalwire' ? '?carrier=signalwire' : '';
    const rawCallStatus = String(
      (req.body as Record<string, string>)?.CallStatus || req.query.CallStatus || '',
    ).toLowerCase();
    const isTerminalCarrierStatus = ['completed', 'canceled', 'failed', 'busy', 'no-answer'].includes(rawCallStatus);
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, lamlCarrier, baseUrl);
    if (!sigCheck.ok) {
      res.status(401).type('text/xml').send('<Response><Reject/></Response>');
      return;
    }
    if (rec?.declined || rec?.status === 'completed' || rec?.status === 'failed' || isTerminalCarrierStatus) {
      res
        .status(200)
        .type('text/xml')
        .send('<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/><Hangup/></Response>');
      return;
    }
    if (rec?.status === 'active') {
      res
        .status(200)
        .type('text/xml')
        .send(
          `<?xml version="1.0" encoding="UTF-8"?><Response><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(callSid)}${carrierSuffix}`)}</Redirect></Response>`,
        );
      return;
    }

    const waitStartedAt = rec?.initiatedAt || rec?.updatedAt || Date.now();

    // Check per-user AI Voice Agent inbound auto-answer routing (instant or fallback after ring)
    if (rec && rec.direction === 'inbound' && rec.status === 'ringing' && !rec.inboundAgentAutoAnswered) {
      const candidate = await resolveInboundAutoAnswerAgent(rec);
      if (candidate) {
        const elapsedMs = Date.now() - waitStartedAt;
        const shouldAnswerNow =
          candidate.routingMode === 'instant' || elapsedMs >= candidate.fallbackRingSec * 1000;
        if (shouldAnswerNow) {
          rec.inboundAgentAutoAnswered = true;
          const answeredAt = markCallAnswered(rec);
          attachLiveCallAgentBridge(callSid, candidate.agent);
          void persistCallStatusToDb(callSid, 'active');
          startCallBillingMeter(callSid);
          broadcastCallStatus(
            {
              providerCallId: callSid,
              status: 'active',
              rawStatus: 'agent-auto-answered',
              answeredAt,
              provider: lamlCarrier,
            },
            rec.workspaceId,
            rec.ownerUserId,
          );
          res
            .status(200)
            .type('text/xml')
            .send(
              `<?xml version="1.0" encoding="UTF-8"?><Response><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(callSid)}${carrierSuffix}`)}</Redirect></Response>`,
            );
          return;
        }
      }
    }

    const rawTimeoutSec = Number.parseInt(process.env.INBOUND_RING_TIMEOUT_SEC || '45', 10);
    const ringTimeoutMs = Math.max(15, Math.min(120, Number.isFinite(rawTimeoutSec) ? rawTimeoutSec : 45)) * 1000;
    if (rec && Date.now() - waitStartedAt >= ringTimeoutMs) {
      clearPendingRetry(rec);
      rec.status = 'completed';
      rec.lastRawStatus = 'no-answer';
      rec.updatedAt = Date.now();
      void finalizeCallBilling(callSid, 0);
      void persistCallStatusToDb(callSid, 'completed', 0);
      broadcastCallStatus(
        { providerCallId: callSid, status: 'completed', rawStatus: 'no-answer', provider: lamlCarrier },
        rec.workspaceId,
        rec.ownerUserId,
      );
      res
        .status(200)
        .type('text/xml')
        .send(
          '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, no one is available to take your call right now.</Say><Hangup/></Response>',
        );
      return;
    }
    res
      .status(200)
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="2"/><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/inbound-wait/${encodeURIComponent(callSid)}${carrierSuffix}`)}</Redirect></Response>`,
      );
  });

  app.post(
    '/api/voice/clone',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedRequest, res) => {
    try {
      const { audioBase64, mimeType, fileName, voiceName } = req.body as {
        audioBase64?: string;
        mimeType?: string;
        fileName?: string;
        voiceName?: string;
      };
      if (!audioBase64 || typeof audioBase64 !== 'string' || audioBase64.length > 14_000_000) {
        res.status(400).json({ error: 'Please provide a valid audio or MP4 sample under 10 MB.' });
        return;
      }
      const normalizedMedia = normalizeVoiceSampleMime(mimeType, fileName);
      if (!normalizedMedia) {
        res.status(400).json({
          error:
            'Unsupported file format. Upload MP3, WAV, M4A, MP4, MOV, AAC, OGG, FLAC, WebM, OPUS, WMA, or AMR.',
        });
        return;
      }
      let audioBuffer = Buffer.from(audioBase64, 'base64');
      if (audioBuffer.length < 1000 || audioBuffer.length > 10 * 1024 * 1024) {
        res.status(400).json({ error: 'Audio sample must be between 1 KB and 10 MB.' });
        return;
      }
      let safeMime = normalizedMedia.mimeType;
      let effectiveBase64 = audioBase64;
      if (normalizedMedia.needsTranscode) {
        try {
          audioBuffer = await convertUploadedMediaToWav24k(audioBuffer, normalizedMedia.ext);
          safeMime = 'audio/wav';
          effectiveBase64 = audioBuffer.toString('base64');
        } catch (transcodeErr) {
          res.status(422).json({
            error:
              transcodeErr instanceof Error
                ? transcodeErr.message
                : 'Could not extract a readable audio track from this file.',
          });
          return;
        }
      }
      const uploadFileName = `sample.${extFromMimeType(safeMime)}`;
      const safeName = typeof voiceName === 'string' && voiceName.trim() ? voiceName.trim().slice(0, 80) : 'Owner Voice';

      const { transcript, stylePrompt, baseVoiceName } = await analyzeVoiceSampleWithGemini(
        safeMime,
        effectiveBase64,
      );

      let registered;
      try {
        registered = await registerClonedVoiceWithActiveProvider({
          audioBuffer,
          safeMime,
          uploadFileName,
          voiceName: safeName,
          transcript,
        });
      } catch (cloneErr) {
        res.status(422).json({
          error: cloneErr instanceof Error ? cloneErr.message : 'Voice cloning failed.',
        });
        return;
      }

      res.json({
        voiceProvider: registered.voiceProvider,
        voiceId: registered.voiceId,
        cloned: registered.cloned,
        warning: registered.warning,
        voiceName: safeName,
        stylePrompt,
        baseVoiceName,
        transcript,
      });
    } catch (err) {
      console.error('Clone route error:', err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Voice cloning failed.' });
    }
  });

  app.post('/api/voice/synthesize', requireAuth, async (req, res) => {
    try {
      const { text, voiceProvider, voiceId, stylePrompt, baseVoiceName } = req.body as {
        text?: string;
        voiceProvider?: string;
        voiceId?: string;
        stylePrompt?: string;
        baseVoiceName?: string;
      };
      if (!text || typeof text !== 'string' || !text.trim() || text.length > 2000) {
        res.status(400).json({ error: 'Text to speak must be 1 to 2000 characters.' });
        return;
      }

      const clip = await synthesizeVoiceClip({
        text: text.trim(),
        voiceProvider: voiceProvider || getProviderStatus().activeVoiceProvider,
        voiceId,
        stylePrompt,
        baseVoiceName,
      });
      const clipId = storeClip(clip.buffer, clip.mimeType);

      res.json({
        clipId,
        audioBase64: clip.buffer.toString('base64'),
        mimeType: clip.mimeType,
        provider: clip.provider,
        estimatedCostCents: clip.estimatedCostCents,
      });
    } catch (err) {
      console.error('Synthesize error:', err);
      const formatted = formatFriendlyError(err, 'Speech synthesis failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post(
    '/api/calls/outbound',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const {
          toPhone,
          fromNumber,
          contactName,
          voiceMode,
          scriptText,
          audioBase64,
          mimeType,
          telephonyProvider,
          voiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
          sendDigits,
          previewOnly,
          agentConfig,
        } = req.body as {
          toPhone?: string;
          fromNumber?: string;
          contactName?: string;
          voiceMode?: 'cloned-live' | 'scripted-tts' | 'normal-direct';
          scriptText?: string;
          audioBase64?: string;
          mimeType?: string;
          telephonyProvider?: string;
          voiceProvider?: string;
          voiceId?: string;
          stylePrompt?: string;
          baseVoiceName?: string;
          sendDigits?: string;
          previewOnly?: boolean;
          agentConfig?: unknown;
        };
        const sanitizedAgent = sanitizeAgentRuntimeConfig(agentConfig);

        if (telephonyProvider !== undefined && !normalizeTelephonyProviderChoice(telephonyProvider)) {
          res.status(400).json({ error: 'Invalid telephony provider. Call Server is required.' });
          return;
        }
        const requestedTelephony = normalizeTelephonyProviderChoice(telephonyProvider);
        if (!previewOnly && requestedTelephony && requestedTelephony !== 'signalwire') {
          res.status(400).json({ error: 'All phone numbers and calls must use Call Server.' });
          return;
        }
        const baseUrl = getBaseUrl(req);
        let effectiveRequestedTelephony: TelephonyCarrier = 'signalwire';
        let requestedFromRaw =
          typeof fromNumber === 'string' && fromNumber.trim()
            ? fromNumber.trim()
            : '';

        // Enforce per-user owned Call Server phone numbers AND prepaid balance for real PSTN calls
        const safeVoiceModeEarly = voiceMode === 'scripted-tts' ? 'scripted-tts' : 'cloned-live';
        let preCallWalletBalanceCents = 0;
        let maxAllowedCallSeconds = 0;
        if (!previewOnly && isSupabaseServerConfigured() && req.workspace?.id && req.user?.uid) {
          const ownedRes = await resolveUserOwnedNumber({
            workspaceId: req.workspace.id,
            userId: req.user.uid,
            requestedFromNumber: requestedFromRaw || undefined,
            preferredProvider: 'signalwire',
            explicitAccessToken: req.accessToken,
          });
          if (!ownedRes.ok || !ownedRes.phoneNumber) {
            res.status(ownedRes.statusCode || 422).json({
              error:
                ownedRes.error ||
                'Purchase your own Call Server phone number under Numbers & Balance before placing calls.',
              requiresOwnedNumber: true,
            });
            return;
          }
          requestedFromRaw = ownedRes.phoneNumber;
          effectiveRequestedTelephony = 'signalwire';

          const wallet = await ensureAndLoadUserWallet(
            req.workspace.id,
            req.user.uid,
            req.accessToken,
          );
          const minRequiredCents = getCallRateCentsPerMin(safeVoiceModeEarly);
          preCallWalletBalanceCents = wallet?.balanceCents ?? 0;
          if (preCallWalletBalanceCents < minRequiredCents) {
            res.status(402).json({
              error: `Insufficient balance (${formatCentsUsd(preCallWalletBalanceCents)}). You need at least ${formatCentsUsd(minRequiredCents)} to start a call. Request a top-up in Numbers & Balance.`,
              insufficientBalance: true,
              balanceCents: preCallWalletBalanceCents,
              requiredCents: minRequiredCents,
            });
            return;
          }
          maxAllowedCallSeconds = computeMaxCallSecondsForBalance(
            preCallWalletBalanceCents,
            safeVoiceModeEarly,
          );
        }

        const status = getProviderStatus(baseUrl, effectiveRequestedTelephony);
        const targetProvider = 'signalwire' as TelephonyCarrier;
        const requestedFromE164 = requestedFromRaw ? toE164Phone(requestedFromRaw) : '';
        const hasValidCustomFrom = Boolean(requestedFromE164 && isValidPhone(requestedFromE164));

        const referenceFrom =
          (hasValidCustomFrom ? requestedFromE164 : '') ||
          status.fromNumber ||
          process.env.TELNYX_FROM_NUMBER ||
          process.env.TWILIO_FROM_NUMBER ||
          getSignalWireConfig().fromNumber ||
          '';
        const cleanedPhone = toE164Phone(toPhone || '', referenceFrom);
        if (!previewOnly && !isValidPhone(cleanedPhone)) {
          res.status(400).json({ error: 'Enter a valid E.164 phone number (e.g., +15551234567).' });
          return;
        }

        let spokenText = typeof scriptText === 'string' ? scriptText.trim().slice(0, 2000) : '';
        if (!spokenText && audioBase64 && typeof audioBase64 === 'string' && audioBase64.length <= 8_000_000) {
          if (!process.env.GEMINI_API_KEY && !getDeepgramApiKey()) {
            res.status(500).json({ error: 'Speech transcription credentials are not configured.' });
            return;
          }
          const baseMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
          const safeMime =
            /^audio\/(wav|mpeg|mp3|webm|ogg|mp4|x-m4a)$/.test(baseMime) ? baseMime : 'audio/webm';
          spokenText = await transcribeAudioWithFallback(safeMime, audioBase64);
          if (!spokenText) {
            res.status(400).json({ error: 'No clear speech detected in your opening voice clip.' });
            return;
          }
        }

        if (!previewOnly) {
          if (targetProvider === 'telnyx' && !(status.telnyxConfigured || (status.telnyxApiKeyConfigured && status.telnyxConnectionIdConfigured && hasValidCustomFrom))) {
            const missing: string[] = [];
            if (!status.telnyxApiKeyConfigured) missing.push('TELNYX_API_KEY');
            if (!status.telnyxFromNumberConfigured && !hasValidCustomFrom) missing.push('caller number');
            if (!status.telnyxConnectionIdConfigured) missing.push('TELNYX_CONNECTION_ID');
            res.status(422).json({
              error:
                missing.length === 1 && missing[0] === 'TELNYX_CONNECTION_ID'
                  ? 'Call Server 1 needs its Voice App linked. Click Auto-Link Voice App or switch Call Server.'
                  : `Call Server 1 is missing ${missing.join(', ')}. Complete setup or purchase a dedicated number first.`,
            });
            return;
          }
          if (targetProvider === 'twilio' && !(status.twilioConfigured || (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && hasValidCustomFrom))) {
            res.status(422).json({
              error:
                'Call Server 2 is missing required server credentials or an active phone number.',
            });
            return;
          }
          const swCfgCheck = getSignalWireConfig();
          const signalwireHasCredentials = Boolean(
            swCfgCheck.projectId &&
              swCfgCheck.apiToken &&
              swCfgCheck.spaceHost &&
              !swCfgCheck.invalidSpaceHost &&
              !swCfgCheck.invalidProjectIdFormat,
          );
          if (targetProvider === 'signalwire' && !signalwireHasCredentials) {
            res.status(422).json({
              error: `Call Server 3 is missing ${swCfgCheck.missing.join(', ')}. Complete server credentials first.`,
            });
            return;
          }
          if (targetProvider === 'signalwire' && !hasValidCustomFrom) {
            res.status(422).json({
              error: 'Purchase your own Call Server phone number under Numbers & Balance before placing calls.',
              requiresOwnedNumber: true,
            });
            return;
          }
        }

        let clip: Awaited<ReturnType<typeof synthesizeVoiceClip>> | null = null;
        let clipId = '';
        let openingMetaToken = '';
        let audioUrl = '';

        const isNormalDirectCall = voiceMode === 'normal-direct' && !sanitizedAgent;
        if (!isNormalDirectCall && !spokenText && sanitizedAgent?.greeting) {
          spokenText = sanitizedAgent.greeting;
        }

        const effectiveVoiceProvider = isNormalDirectCall
          ? 'direct-mic'
          : sanitizedAgent && sanitizedAgent.voiceEngine !== 'cloned-voice'
            ? 'deepgram-aura'
            : voiceProvider || status.activeVoiceProvider;
        const effectiveVoiceId =
          effectiveVoiceProvider === 'deepgram-aura'
            ? sanitizedAgent?.auraVoiceModel || voiceId
            : voiceId;

        if (!isNormalDirectCall && spokenText) {
          clip = await synthesizeVoiceClip({
            text: spokenText,
            voiceProvider: effectiveVoiceProvider,
            voiceId: effectiveVoiceId,
            stylePrompt,
            baseVoiceName,
          });
          clipId = storeClip(clip.buffer, clip.mimeType, clip.mulawBuffer);
          openingMetaToken = signClipMeta({
            text: spokenText,
            voiceProvider: effectiveVoiceProvider,
            voiceId: effectiveVoiceId,
            stylePrompt,
            baseVoiceName,
          });
          audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, openingMetaToken || undefined);
        }

        const voiceCostCents = clip?.estimatedCostCents ?? 0;
        const activeVoiceName = isNormalDirectCall
          ? 'direct-mic'
          : clip?.provider || voiceProvider || status.activeVoiceProvider;
        const safeVoiceMode = voiceMode === 'scripted-tts' ? 'scripted-tts' : 'cloned-live';
        const staffDisplayName =
          req.workspaceMember?.display_name || req.user?.displayName || req.user?.email || 'Member';
        const insertCallLog = async (params: {
          statusValue: string;
          telephony: string;
          providerCallId: string;
          estimatedCostCents: number;
        }): Promise<string> => {
          if (!isSupabaseServerConfigured() || !req.workspace?.id || !req.user?.uid) return '';
          try {
            const { data: logRow } = await getSupabaseAdmin()
              .from('call_logs')
              .insert({
                workspace_id: req.workspace.id,
                user_id: req.user.uid,
                from_phone: requestedFromE164 || '',
                contact_phone: cleanedPhone || (toPhone || 'Browser Audio Test'),
                contact_name: (contactName || cleanedPhone || toPhone || 'Audio Test').trim().slice(0, 120),
                direction: 'outbound',
                status: params.statusValue,
                voice_mode: safeVoiceMode,
                script_text: isNormalDirectCall ? '[Normal Direct Call]' : spokenText || '[Live AI-Converted Call]',
                duration_sec: 0,
                telephony_provider: params.telephony,
                voice_provider: activeVoiceName,
                provider_call_id: params.providerCallId,
                estimated_cost_cents: params.estimatedCostCents,
                staff_uid: req.user.uid,
                staff_name: staffDisplayName,
              })
              .select('id')
              .single();
            return logRow?.id ? String(logRow.id) : '';
          } catch {
            return '';
          }
        };

        if (!previewOnly && (status.activeTelephonyProvider || targetProvider)) {
          const reachability = await probePublicWebhookUrl(baseUrl);
          if (!reachability.reachable) {
            res.status(422).json({ error: reachability.message });
            return;
          }
        }

      const effectiveTelnyxConnectionId = getEffectiveTelnyxConnectionIdSync();
      if (
        !previewOnly &&
        (targetProvider === 'telnyx' ||
          (!targetProvider && status.activeTelephonyProvider === 'telnyx')) &&
        process.env.TELNYX_API_KEY &&
        effectiveTelnyxConnectionId
      ) {
        const telnyxStreamToken = signMediaStreamToken('outbound', 'telnyx');
        const telnyxStreamUrl = `${baseUrl.replace(/^http/i, 'ws')}/api/telnyx/media-stream?sig=${encodeURIComponent(signTelnyxStreamSecret())}&token=${encodeURIComponent(telnyxStreamToken)}`;
        const telnyxFromE164 = await resolveCarrierFromNumber(
          'telnyx',
          hasValidCustomFrom ? requestedFromE164 : '',
        );
        if (!telnyxFromE164) {
          res.status(422).json({
            error: 'Call Server 1 has no active caller ID number. Purchase or configure a Telnyx number first.',
          });
          return;
        }
        const telnyxPayload: Record<string, unknown> = {
          connection_id: effectiveTelnyxConnectionId,
          to: cleanedPhone,
          from: telnyxFromE164,
          webhook_url: `${baseUrl}/api/webhooks/telnyx/call`,
          stream_url: telnyxStreamUrl,
          stream_track: 'inbound_track',
          stream_codec: 'PCMU',
          stream_bidirectional_mode: 'rtp',
          stream_bidirectional_codec: 'PCMU',
          stream_bidirectional_target_legs: 'self',
        };
        const placeTelnyxCall = () =>
          fetch('https://api.telnyx.com/v2/calls', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(telnyxPayload),
          });
        let callResp = await placeTelnyxCall();
        let errText = callResp.ok ? '' : await callResp.text();
        if (
          !callResp.ok &&
          (errText.includes('10010') ||
            errText.includes('D38') ||
            errText.toLowerCase().includes('no outbound profile assigned'))
        ) {
          const autoAttached = await assignTelnyxOutboundVoiceProfile(
            process.env.TELNYX_API_KEY,
            effectiveTelnyxConnectionId,
            undefined,
            baseUrl,
          );
          if (autoAttached.ok) {
            callResp = await placeTelnyxCall();
            errText = callResp.ok ? '' : await callResp.text();
          }
        }
        if (!callResp.ok) {
          res.status(422).json({ error: `Call Server 1 outbound call error: ${errText}` });
          return;
        }
        const callData = (await callResp.json()) as { data?: { call_control_id?: string } };
        const providerCallId = callData.data?.call_control_id || '';
        const logId = await insertCallLog({
          statusValue: 'ringing',
          telephony: 'telnyx',
          providerCallId,
          estimatedCostCents: 0,
        });
        if (providerCallId) {
          pruneLiveCalls();
          liveCallStore.set(providerCallId, {
            status: 'ringing',
            provider: 'telnyx',
            direction: 'outbound',
            fromPhone: telnyxFromE164,
            toPhone: cleanedPhone,
            workspaceId: req.workspace!.id,
            ownerUserId: req.user!.uid,
            callLogId: logId || undefined,
            voiceMode: safeVoiceMode,
            billingAccessToken: req.accessToken,
            totalBilledCents: 0,
            pendingClipIds: [],
            pendingOpeningAudioUrl: audioUrl || undefined,
            pendingOpeningClipId: clipId || undefined,
            pendingOpeningMetaToken: openingMetaToken || undefined,
            initiatedAt: Date.now(),
            notFoundPollCount: 0,
            updatedAt: Date.now(),
          });
          if (sanitizedAgent) {
            attachLiveCallAgentBridge(providerCallId, sanitizedAgent);
          }
        }
        res.json({
          mode: 'pstn',
          telephonyProvider: 'telnyx',
          voiceProvider: activeVoiceName,
          providerCallId,
          logId,
          initialStatus: 'ringing',
          clipId,
          transcript: spokenText,
          audioBase64: clip ? clip.buffer.toString('base64') : '',
          mimeType: clip ? clip.mimeType : '',
          estimatedCostCents: 0,
          walletBalanceCents: preCallWalletBalanceCents,
          maxAllowedCallSeconds,
        });
        return;
      }

      if (
        !previewOnly &&
        (targetProvider === 'twilio' ||
          (!targetProvider && status.activeTelephonyProvider === 'twilio')) &&
        process.env.TWILIO_ACCOUNT_SID &&
        process.env.TWILIO_AUTH_TOKEN
      ) {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const authToken = process.env.TWILIO_AUTH_TOKEN;
        const twilioFromE164 = await resolveCarrierFromNumber(
          'twilio',
          hasValidCustomFrom ? requestedFromE164 : '',
        );
        if (!twilioFromE164) {
          res.status(422).json({
            error: 'Call Server 2 has no active caller ID number. Purchase or configure a number first.',
          });
          return;
        }
        const twimlUrl =
          clipId && openingMetaToken
            ? `${baseUrl}/api/twilio/stream-twiml/${clipId}?t=${encodeURIComponent(openingMetaToken)}`
            : `${baseUrl}/api/twilio/stream-twiml/${clipId || 'live'}`;
        const body = new URLSearchParams({
          To: cleanedPhone,
          From: twilioFromE164,
          Url: twimlUrl,
          StatusCallback: `${baseUrl}/api/webhooks/twilio/call-status`,
        });
        const cleanInitialDigits = typeof sendDigits === 'string' ? sanitizeDtmfDigits(sendDigits) : '';
        if (cleanInitialDigits) {
          body.append('SendDigits', cleanInitialDigits);
        }
        body.append('StatusCallbackEvent', 'initiated');
        body.append('StatusCallbackEvent', 'ringing');
        body.append('StatusCallbackEvent', 'answered');
        body.append('StatusCallbackEvent', 'completed');
        const callResp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body,
        });
        if (!callResp.ok) {
          const errText = await callResp.text();
          res.status(422).json({ error: `Call Server 2 outbound call error: ${errText}` });
          return;
        }
        const callData = (await callResp.json()) as { sid?: string; status?: string };
        const providerCallId = callData.sid || '';
        const logId = await insertCallLog({
          statusValue: 'ringing',
          telephony: 'twilio',
          providerCallId,
          estimatedCostCents: 0,
        });
        if (providerCallId) {
          pruneLiveCalls();
          liveCallStore.set(providerCallId, {
            status: 'ringing',
            provider: 'twilio',
            direction: 'outbound',
            fromPhone: twilioFromE164,
            toPhone: cleanedPhone,
            workspaceId: req.workspace!.id,
            ownerUserId: req.user!.uid,
            callLogId: logId || undefined,
            voiceMode: safeVoiceMode,
            billingAccessToken: req.accessToken,
            totalBilledCents: 0,
            pendingClipIds: [],
            initiatedAt: Date.now(),
            notFoundPollCount: 0,
            updatedAt: Date.now(),
          });
          if (sanitizedAgent) {
            attachLiveCallAgentBridge(providerCallId, sanitizedAgent);
          }
        }
        res.json({
          mode: 'pstn',
          telephonyProvider: 'twilio',
          voiceProvider: activeVoiceName,
          providerCallId,
          logId,
          initialStatus: 'ringing',
          clipId,
          transcript: spokenText,
          audioBase64: clip ? clip.buffer.toString('base64') : '',
          mimeType: clip ? clip.mimeType : '',
          estimatedCostCents: 0,
          walletBalanceCents: preCallWalletBalanceCents,
          maxAllowedCallSeconds,
        });
        return;
      }

      if (
        !previewOnly &&
        (status.activeTelephonyProvider === 'signalwire' || targetProvider === 'signalwire')
      ) {
        const sw = getSignalWireConfig();
        const swFromE164 = await resolveCarrierFromNumber(
          'signalwire',
          hasValidCustomFrom ? requestedFromE164 : '',
        );
        if (!swFromE164) {
          res.status(422).json({
            error: 'Call Server 3 has no active caller ID number. Purchase or configure a number first.',
          });
          return;
        }
        if (sw.projectId && sw.apiToken && sw.spaceHost) {
          const lamlParams = new URLSearchParams({ carrier: 'signalwire' });
          if (clipId && openingMetaToken) lamlParams.set('t', openingMetaToken);
          const lamlUrl = `${baseUrl}/api/twilio/stream-twiml/${clipId || 'live'}?${lamlParams.toString()}`;
          const body = new URLSearchParams({
            To: cleanedPhone,
            From: swFromE164,
            Url: lamlUrl,
            StatusCallback: `${baseUrl}/api/webhooks/signalwire/call-status`,
          });
          const cleanInitialDigits = typeof sendDigits === 'string' ? sanitizeDtmfDigits(sendDigits) : '';
          if (cleanInitialDigits) {
            body.append('SendDigits', cleanInitialDigits);
          }
          body.append('StatusCallbackEvent', 'initiated');
          body.append('StatusCallbackEvent', 'ringing');
          body.append('StatusCallbackEvent', 'answered');
          body.append('StatusCallbackEvent', 'completed');
          const callResp = await fetch(
            `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/Calls.json`,
            {
              method: 'POST',
              headers: {
                Authorization: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body,
            },
          );
          if (!callResp.ok) {
            const errText = await callResp.text();
            const isAuthErr =
              callResp.status === 401 ||
              callResp.status === 403 ||
              /unauthorized/i.test(errText);
            const friendlyErr = isAuthErr
              ? await diagnoseSignalWireAuthError(sw, errText, 'voice')
              : `Call Server 3 outbound call error: ${errText}`;
            res.status(422).json({ error: friendlyErr });
            return;
          }
          const callData = (await callResp.json()) as { sid?: string; status?: string };
          const providerCallId = callData.sid || '';
          const logId = await insertCallLog({
            statusValue: 'ringing',
            telephony: 'signalwire',
            providerCallId,
            estimatedCostCents: 0,
          });
          if (providerCallId) {
            pruneLiveCalls();
            liveCallStore.set(providerCallId, {
              status: 'ringing',
              provider: 'signalwire',
              direction: 'outbound',
              fromPhone: swFromE164,
              toPhone: cleanedPhone,
              workspaceId: req.workspace!.id,
              ownerUserId: req.user!.uid,
              callLogId: logId || undefined,
              voiceMode: safeVoiceMode,
              billingAccessToken: req.accessToken,
              totalBilledCents: 0,
              pendingClipIds: [],
              initiatedAt: Date.now(),
              notFoundPollCount: 0,
              updatedAt: Date.now(),
            });
            if (sanitizedAgent) {
              attachLiveCallAgentBridge(providerCallId, sanitizedAgent);
            }
          }
          res.json({
            mode: 'pstn',
            telephonyProvider: 'signalwire',
            voiceProvider: activeVoiceName,
            providerCallId,
            logId,
            initialStatus: 'ringing',
            clipId,
            transcript: spokenText,
            audioBase64: clip ? clip.buffer.toString('base64') : '',
            mimeType: clip ? clip.mimeType : '',
            estimatedCostCents: 0,
            walletBalanceCents: preCallWalletBalanceCents,
            maxAllowedCallSeconds,
          });
          return;
        }
      }

      const previewLogId = await insertCallLog({
        statusValue: 'local-preview',
        telephony: 'browser-audio',
        providerCallId: '',
        estimatedCostCents: voiceCostCents,
      });
      res.json({
        mode: 'local-preview',
        telephonyProvider: 'browser-audio',
        voiceProvider: activeVoiceName,
        providerCallId: '',
        logId: previewLogId,
        clipId,
        transcript: spokenText,
        audioBase64: clip ? clip.buffer.toString('base64') : '',
        mimeType: clip ? clip.mimeType : '',
        estimatedCostCents: voiceCostCents,
      });
    } catch (err) {
      console.error('Outbound call error:', err);
      const formatted = formatFriendlyError(err, 'Outbound call failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post(
    '/api/calls/:providerCallId/speak',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        if (providerCallId && providerCallId !== 'local') {
          const owns = await verifyUserOwnsCall({
            userId: req.user!.uid,
            workspaceId: req.workspace!.id,
            providerCallId,
            inMemoryOwnerId: liveCallStore.get(providerCallId)?.ownerUserId,
          });
          if (!owns) {
            res.status(403).json({ error: 'You do not have access to this call.' });
            return;
          }
        }
        const { text, voiceProvider, voiceId, stylePrompt, baseVoiceName } = req.body as {
          text?: string;
          voiceProvider?: string;
          voiceId?: string;
          stylePrompt?: string;
          baseVoiceName?: string;
        };
        if (!text || typeof text !== 'string' || !text.trim() || text.length > 2000) {
          res.status(400).json({ error: 'Phrase text is required (1 to 2000 chars).' });
          return;
        }

        const selectedVoiceProvider = voiceProvider || getProviderStatus().activeVoiceProvider;
        const clip = await synthesizeVoiceClip({
          text: text.trim(),
          voiceProvider: selectedVoiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
        });
        const clipId = storeClip(clip.buffer, clip.mimeType, clip.mulawBuffer);
        const baseUrl = getBaseUrl(req);
        const metaToken = signClipMeta({
          text: text.trim(),
          voiceProvider: selectedVoiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
        });
        const audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, metaToken);

        try {
          await pushAudioToLiveCall({ providerCallId, clipId, audioUrl, baseUrl, metaToken });
        } catch (playErr) {
          res.status(422).json({ error: playErr instanceof Error ? playErr.message : 'Live call playback failed.' });
          return;
        }

        res.json({
          clipId,
          audioBase64: clip.buffer.toString('base64'),
          mimeType: clip.mimeType,
          provider: clip.provider,
          estimatedCostCents: clip.estimatedCostCents,
        });
      } catch (err) {
        console.error('Mid-call speak error:', err);
        const formatted = formatFriendlyError(err, 'Live voice speak failed.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  app.post(
    '/api/calls/:providerCallId/speak-audio',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        if (providerCallId && providerCallId !== 'local') {
          const owns = await verifyUserOwnsCall({
            userId: req.user!.uid,
            workspaceId: req.workspace!.id,
            providerCallId,
            inMemoryOwnerId: liveCallStore.get(providerCallId)?.ownerUserId,
          });
          if (!owns) {
            res.status(403).json({ error: 'You do not have access to this call.' });
            return;
          }
        }
        const {
          audioBase64,
          mimeType,
          voiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
          engine,
          removeBackgroundNoise,
        } = req.body as {
          audioBase64?: string;
          mimeType?: string;
          voiceProvider?: string;
          voiceId?: string;
          stylePrompt?: string;
          baseVoiceName?: string;
          engine?: string;
          removeBackgroundNoise?: boolean;
        };
        if (!audioBase64 || typeof audioBase64 !== 'string' || audioBase64.length > 8_000_000) {
          res.status(400).json({ error: 'Please provide a valid spoken audio clip.' });
          return;
        }

        const baseMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
        const safeMime =
          /^audio\/(wav|mpeg|mp3|webm|ogg|mp4|x-m4a)$/.test(baseMime) ? baseMime : 'audio/webm';
        const selectedVoiceProvider = voiceProvider || getProviderStatus().activeVoiceProvider;

        // Keep HTTP fallback on ElevenLabs Voice Changer S2S if the WebSocket momentarily drops during a Direct S2S call
        const canUseDirectS2s =
          engine === 'speech-to-speech' &&
          safeMime === 'audio/wav' &&
          Boolean(process.env.ELEVENLABS_API_KEY) &&
          selectedVoiceProvider === 'elevenlabs' &&
          Boolean(voiceId && !voiceId.startsWith('gemini-'));

        if (canUseDirectS2s && voiceId) {
          const checked = analyzeAndNormalizeS2sWav(Buffer.from(audioBase64, 'base64'));
          if (!checked.ok) {
            res.status(400).json({ error: 'No clear speech detected. Please try speaking closer to the microphone.' });
            return;
          }
          const { resp, modelId: usedModel, usedFallbackModel } =
            await openElevenLabsVoiceChangerStream({
              wavBuffer: checked.wavBuffer,
              voiceId,
              removeBackgroundNoise: removeBackgroundNoise !== false,
            });
          const rawMulaw = Buffer.from(await resp.arrayBuffer());
          if (rawMulaw.length === 0) {
            res.status(422).json({ error: 'ElevenLabs Voice Changer returned empty audio.' });
            return;
          }
          const wavBuf = mulawBufferToWav(rawMulaw);
          const clipId = storeClip(wavBuf, 'audio/wav', rawMulaw);
          const baseUrl = getBaseUrl(req);
          const metaToken = signClipMeta({
            text: '(Direct Speech-to-Speech)',
            voiceProvider: selectedVoiceProvider,
            voiceId,
            stylePrompt,
            baseVoiceName,
          });
          const audioUrl = buildAudioUrl(baseUrl, clipId, 'audio/wav', metaToken);
          try {
            await pushAudioToLiveCall({ providerCallId, clipId, audioUrl, baseUrl, metaToken });
          } catch (playErr) {
            res.status(422).json({ error: playErr instanceof Error ? playErr.message : 'Live call playback failed.' });
            return;
          }
          const approxSec = Math.max(1, checked.durationMs / 1000);
          res.json({
            transcript: '(Direct Speech-to-Speech)',
            clipId,
            audioBase64: wavBuf.toString('base64'),
            mimeType: 'audio/wav',
            provider: 'elevenlabs-s2s',
            model: usedModel,
            usedFallbackModel,
            estimatedCostCents: Number((approxSec * 0.35).toFixed(3)),
          });
          return;
        }

        if (!process.env.GEMINI_API_KEY) {
          res.status(500).json({ error: 'GEMINI_API_KEY is not configured.' });
          return;
        }

        const transcript = await transcribeAudioWithFallback(safeMime, audioBase64);
        if (!transcript) {
          res.status(400).json({ error: 'No clear speech detected. Please try speaking closer to the microphone.' });
          return;
        }

        const clip = await synthesizeVoiceClip({
          text: transcript,
          voiceProvider: selectedVoiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
        });
        const clipId = storeClip(clip.buffer, clip.mimeType, clip.mulawBuffer);
        const baseUrl = getBaseUrl(req);
        const metaToken = signClipMeta({
          text: transcript,
          voiceProvider: selectedVoiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
        });
        const audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, metaToken);

        try {
          await pushAudioToLiveCall({ providerCallId, clipId, audioUrl, baseUrl, metaToken });
        } catch (playErr) {
          res.status(422).json({ error: playErr instanceof Error ? playErr.message : 'Live call playback failed.' });
          return;
        }

        res.json({
          transcript,
          clipId,
          audioBase64: clip.buffer.toString('base64'),
          mimeType: clip.mimeType,
          provider: clip.provider,
          estimatedCostCents: clip.estimatedCostCents,
        });
      } catch (err) {
        console.error('Mid-call speak-audio error:', err);
        const formatted = formatFriendlyError(err, 'Mic-to-cloned-voice failed.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  app.post(
    '/api/calls/:providerCallId/dtmf',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        if (providerCallId && providerCallId !== 'local') {
          const owns = await verifyUserOwnsCall({
            userId: req.user!.uid,
            workspaceId: req.workspace!.id,
            providerCallId,
            inMemoryOwnerId: liveCallStore.get(providerCallId)?.ownerUserId,
          });
          if (!owns) {
            res.status(403).json({ error: 'You do not have access to this call.' });
            return;
          }
        }
        const { digits } = req.body as { digits?: string };
        if (!digits || typeof digits !== 'string') {
          res.status(400).json({ error: 'Keypad digits are required.' });
          return;
        }
        const result = await sendDtmfToLiveCall({
          providerCallId,
          digits,
          baseUrl: getBaseUrl(req),
        });
        res.json({
          ok: true,
          digits: result.digits,
          queued: Boolean(result.queued),
          notice: result.notice || '',
        });
      } catch (err) {
        res.status(422).json({ error: err instanceof Error ? err.message : 'Could not send keypad tone.' });
      }
    },
  );

  app.get(
    '/api/calls/:providerCallId/status',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        if (!providerCallId || providerCallId === 'local') {
          res.json({ status: 'active', provider: 'browser-audio' });
          return;
        }
        const owns = await verifyUserOwnsCall({
          userId: req.user!.uid,
          workspaceId: req.workspace!.id,
          providerCallId,
          inMemoryOwnerId: liveCallStore.get(providerCallId)?.ownerUserId,
        });
        if (!owns) {
          res.status(403).json({ error: 'You do not have access to this call.' });
          return;
        }
      const cached = liveCallStore.get(providerCallId);
      const forceLive = req.query.live === '1';
      if (cached && (cached.status === 'completed' || cached.status === 'failed')) {
        res.json({
          status: cached.status,
          rawStatus: cached.lastRawStatus || cached.status,
          provider: cached.provider,
          carrierRinging: Boolean(cached.carrierRingingConfirmed),
          sipCode: cached.lastSipCode || '',
          failureKind: cached.lastFailureKind,
          failureReason: cached.lastFailureReason || '',
          notificationSummary: cached.lastFailureDetail || '',
        });
        return;
      }
      if (cached && cached.status === 'active' && !forceLive && Date.now() - cached.updatedAt < 2500) {
        res.json({
          status: cached.status,
          rawStatus: cached.lastRawStatus || 'active',
          provider: cached.provider,
          carrierRinging: true,
          streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached.twimlStarted),
        });
        return;
      }

      const status = getProviderStatus();
      const laml = getLamlCallConfig(providerCallId);
      if (
        laml &&
        (cached?.provider === 'twilio' ||
          cached?.provider === 'signalwire' ||
          providerCallId.startsWith('CA') ||
          /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(providerCallId) ||
          (laml.provider === 'signalwire' && status.activeTelephonyProvider === 'signalwire'))
      ) {
        const state = await fetchTwilioCallState(laml, providerCallId, forceLive);
        if (!state.found && state.rawStatus === 'not-found') {
          const nfCount = (cached?.notFoundPollCount || 0) + 1;
          const ageMs = cached ? Date.now() - (cached.initiatedAt || cached.updatedAt) : 15_000;
          if (cached) {
            cached.notFoundPollCount = nfCount;
            if (state.notificationSummary) cached.lastFailureDetail = state.notificationSummary;
            cached.updatedAt = Date.now();
          }
          if (cached && (cached.status === 'ringing' || cached.status === 'active') && (nfCount < 4 || ageMs < 12_000)) {
            res.json({
              status: cached.status,
              rawStatus: 'lookup-pending',
              carrierRinging: Boolean(cached.carrierRingingConfirmed),
              duration: 0,
              provider: laml.provider,
              streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached.twimlStarted),
              notificationSummary: state.notificationSummary || cached.lastFailureDetail || '',
            });
            return;
          }
          if (cached && nfCount >= 4) {
            cached.status = 'completed';
            cached.lastRawStatus = cached.lastRawStatus || 'not-found';
          }
          res.json({
            status: 'completed',
            rawStatus: cached?.lastRawStatus || 'not-found',
            carrierRinging: Boolean(cached?.carrierRingingConfirmed),
            duration: 0,
            provider: laml.provider,
            streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached?.twimlStarted),
            notificationSummary: state.notificationSummary || cached?.lastFailureDetail || '',
          });
          return;
        }
        if (state.isTransient) {
          res.json({
            status: cached?.status || 'ringing',
            rawStatus: 'lookup-pending',
            carrierRinging: Boolean(cached?.carrierRingingConfirmed),
            answeredAt: cached?.answeredAt,
            duration: 0,
            provider: laml.provider,
            streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached?.twimlStarted),
            notificationSummary: cached?.lastFailureDetail || '',
          });
          return;
        }
        const confirmedRinging = Boolean(state.carrierRinging || cached?.carrierRingingConfirmed);
        const streamLive = Boolean(twilioLiveStreams.get(providerCallId) || cached?.twimlStarted);
        // Only treat an outbound call as truly answered ('active') when carrier confirms in-progress/answered
        // WITH either a carrier start_time, an active media stream/TwiML execution, or prior answeredAt.
        // Never flip an unanswered inbound call to 'active' via REST polling!
        const isTrulyAnswered =
          state.mappedStatus === 'active' &&
          (cached?.direction === 'inbound'
            ? Boolean(cached.answeredAt)
            : Boolean(cached?.answeredAt || streamLive || state.hasStartTime));
        const effectiveStatus: LiveCallRecord['status'] =
          state.mappedStatus === 'active' && !isTrulyAnswered
            ? 'ringing'
            : state.mappedStatus;

        if (cached) {
          cached.notFoundPollCount = 0;
          if (state.carrierRinging) cached.carrierRingingConfirmed = true;
          if (isTrulyAnswered) {
            const wasUnanswered = !cached.answeredAt;
            markCallAnswered(cached);
            if (wasUnanswered) {
              void persistCallStatusToDb(providerCallId, 'active');
              startCallBillingMeter(providerCallId);
            }
          } else if (effectiveStatus === 'completed' || effectiveStatus === 'failed') {
            cached.status = effectiveStatus;
            void finalizeCallBilling(providerCallId, state.durationSec);
          } else if (canAdvanceCallStatus(cached.status, effectiveStatus)) {
            cached.status = effectiveStatus;
          }
          cached.lastRawStatus = state.rawStatus || cached.lastRawStatus;
          if (state.notificationSummary) cached.lastFailureDetail = state.notificationSummary;
          if (state.failureKind) cached.lastFailureKind = state.failureKind;
          if (state.failureReason) cached.lastFailureReason = state.failureReason;
          cached.updatedAt = Date.now();
        }
        const answeredDurationSec =
          cached?.answeredAt
            ? Math.max(0, Math.floor((Date.now() - cached.answeredAt) / 1000))
            : 0;
        res.json({
          status: effectiveStatus,
          rawStatus: state.rawStatus,
          carrierRinging: confirmedRinging,
          answeredAt: cached?.answeredAt,
          duration: cached?.answeredAt ? answeredDurationSec : 0,
          provider: laml.provider,
          sipCode: cached?.lastSipCode || '',
          failureKind: state.failureKind || cached?.lastFailureKind,
          failureReason: state.failureReason || cached?.lastFailureReason || '',
          streamConnected: streamLive,
          notificationSummary: state.notificationSummary || cached?.lastFailureDetail || '',
        });
        return;
      }

      if (
        (cached?.provider === 'telnyx' ||
          /^(v\d+:|call_)/i.test(providerCallId) ||
          (!cached && !laml && status.activeTelephonyProvider === 'telnyx')) &&
        process.env.TELNYX_API_KEY
      ) {
        const r = await fetch(`https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}`, {
          headers: { Authorization: `Bearer ${process.env.TELNYX_API_KEY}` },
        });
        if (r.status === 404) {
          const nfCount = (cached?.notFoundPollCount || 0) + 1;
          const ageMs = cached ? Date.now() - (cached.initiatedAt || cached.updatedAt) : 15_000;
          if (cached) {
            cached.notFoundPollCount = nfCount;
            cached.updatedAt = Date.now();
          }
          if (cached && (cached.status === 'ringing' || cached.status === 'active') && (nfCount < 4 || ageMs < 12_000)) {
            res.json({
              status: cached.status,
              rawStatus: 'lookup-pending',
              provider: 'telnyx',
              streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached.twimlStarted),
              notificationSummary: cached.lastFailureDetail || '',
            });
            return;
          }
          if (cached && nfCount >= 4) {
            cached.status = 'completed';
            cached.lastRawStatus = cached.lastRawStatus || 'not-found';
          }
          res.json({
            status: 'completed',
            rawStatus: cached?.lastRawStatus || 'not-found',
            provider: 'telnyx',
            notificationSummary: cached?.lastFailureDetail || '',
          });
          return;
        }
        if (r.ok) {
          const data = (await r.json()) as {
            data?: { is_alive?: boolean; state?: string };
          };
          const state = (data.data?.state || '').toLowerCase();
          const isAlive = data.data?.is_alive;
          const mapped: LiveCallRecord['status'] =
            isAlive === false
              ? 'completed'
              : state === 'answered' || state === 'bridged' || state === 'parked' || state === 'active'
                ? 'active'
                : cached?.status || 'ringing';
          if (cached) {
            const prevUpdatedAt = cached.updatedAt;
            cached.notFoundPollCount = 0;
            cached.status = mapped;
            if (state) cached.lastRawStatus = state;
            cached.updatedAt = Date.now();
            if (
              mapped === 'active' &&
              cached.pendingOpeningAudioUrl &&
              !twilioLiveStreams.get(providerCallId)?.bidirectional &&
              Date.now() - prevUpdatedAt >= 900
            ) {
              const openingUrl = cached.pendingOpeningAudioUrl;
              cached.pendingOpeningAudioUrl = undefined;
              cached.pendingOpeningClipId = undefined;
              cached.pendingOpeningMetaToken = undefined;
              void fetch(
                `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/playback_start`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({ audio_url: openingUrl }),
                },
              ).catch(() => {});
            }
          }
          res.json({
            status: mapped,
            rawStatus: state || cached?.lastRawStatus || '',
            provider: 'telnyx',
            streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached?.twimlStarted),
            notificationSummary: cached?.lastFailureDetail || '',
          });
          return;
        }
      }

      res.json({
        status: cached?.status || 'ringing',
        rawStatus: cached?.lastRawStatus || '',
        provider: cached?.provider || 'unknown',
        notificationSummary: cached?.lastFailureDetail || '',
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Status check failed.' });
    }
  });

  app.get(
    '/api/calls/inbound/pending',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        pruneLiveCalls();
        const wsId = req.workspace!.id;
        const userId = req.user!.uid;
        const ownedNumberSet = new Set<string>();
        if (isSupabaseServerConfigured()) {
          const dbClient = getSupabaseServiceClient() || getSupabaseAdmin();
          const [{ data: userNums }, { data: walletRows }] = await Promise.all([
            dbClient
              .from('phone_numbers')
              .select('phone_number')
              .eq('workspace_id', wsId)
              .or(`owner_user_id.eq.${userId},and(owner_user_id.is.null,purchased_by.eq.${userId})`)
              .eq('telephony_provider', 'signalwire')
              .eq('status', 'active'),
            dbClient
              .from('user_wallets')
              .select('active_phone_number')
              .eq('workspace_id', wsId)
              .eq('user_id', userId)
              .limit(1),
          ]);
          for (const row of userNums || []) {
            if (row.phone_number) {
              ownedNumberSet.add(toE164Phone(String(row.phone_number)) || String(row.phone_number));
            }
          }
          const walletPhone = walletRows?.[0]?.active_phone_number
            ? String(walletRows[0].active_phone_number).trim()
            : '';
          if (walletPhone) {
            ownedNumberSet.add(toE164Phone(walletPhone) || walletPhone);
          }
        }
        const pending: IncomingCallEvent[] = [];
        for (const [id, rec] of liveCallStore.entries()) {
          if (rec.direction === 'inbound' && rec.status === 'ringing' && !rec.declined) {
            const normTo = toE164Phone(rec.toPhone || '') || (rec.toPhone || '').trim();
            if (!rec.workspaceId && !rec.ownerUserId && normTo && ownedNumberSet.has(normTo)) {
              rec.workspaceId = wsId;
              rec.ownerUserId = userId;
            }
            if (rec.workspaceId !== wsId || rec.ownerUserId !== userId) continue;
            pending.push({
              id,
              providerCallId: id,
              fromPhone: rec.fromPhone || 'Unknown caller',
              toPhone: rec.toPhone || '',
              provider: rec.provider,
              channel: rec.channel,
              receivedAt: new Date(rec.updatedAt).toISOString(),
            });
          }
        }
        if (pending.length === 0 && ownedNumberSet.size > 0) {
          const sw = getSignalWireConfig();
          if (sw.projectId && sw.apiToken && sw.spaceHost) {
            const accountsBaseUrl = `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}`;
            const authHeader = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;
            const nowMs = Date.now();
            const [ringRes, activeRes] = await Promise.all([
              fetch(`${accountsBaseUrl}/Calls.json?Status=ringing&PageSize=10`, {
                headers: { Authorization: authHeader },
              }).catch(() => null),
              fetch(`${accountsBaseUrl}/Calls.json?Status=in-progress&PageSize=10`, {
                headers: { Authorization: authHeader },
              }).catch(() => null),
            ]);
            if (ringRes && !ringRes.ok) {
              console.warn(`[Pending Inbound] SignalWire ringing poll returned HTTP ${ringRes.status}`);
            }
            if (activeRes && !activeRes.ok) {
              console.warn(`[Pending Inbound] SignalWire in-progress poll returned HTTP ${activeRes.status}`);
            }
            const combinedCalls: Array<{
              sid?: string;
              from?: string;
              to?: string;
              direction?: string;
              status?: string;
              start_time?: string;
              date_created?: string;
            }> = [];
            if (ringRes?.ok) {
              const d = (await ringRes.json()) as { calls?: typeof combinedCalls };
              if (d.calls) combinedCalls.push(...d.calls);
            }
            if (activeRes?.ok) {
              const d = (await activeRes.json()) as { calls?: typeof combinedCalls };
              if (d.calls) {
                for (const c of d.calls) {
                  const createdMs = c.date_created ? Date.parse(c.date_created) : 0;
                  if (createdMs && nowMs - createdMs <= 45_000) {
                    combinedCalls.push(c);
                  }
                }
              }
            }
            const seen = new Set<string>();
            for (const c of combinedCalls) {
              if (!c.sid || seen.has(c.sid)) continue;
              seen.add(c.sid);
              if (!c.direction?.toLowerCase().includes('inbound')) continue;
              const normTo = toE164Phone(c.to || '') || (c.to || '').trim();
              if (!normTo || !ownedNumberSet.has(normTo)) continue;
              const existing = liveCallStore.get(c.sid);
              if (existing?.declined || existing?.status === 'active' || existing?.status === 'completed') {
                continue;
              }
              if (existing && !existing.ownerUserId && !existing.workspaceId) {
                existing.workspaceId = wsId;
                existing.ownerUserId = userId;
                existing.updatedAt = Date.now();
              } else if (existing && (existing.ownerUserId !== userId || existing.workspaceId !== wsId)) {
                continue;
              }
              if (!existing) {
                liveCallStore.set(c.sid, {
                  status: 'ringing',
                  provider: 'signalwire',
                  direction: 'inbound',
                  fromPhone: c.from || 'Unknown caller',
                  toPhone: normTo,
                  workspaceId: wsId,
                  ownerUserId: userId,
                  pendingClipIds: [],
                  initiatedAt: Date.now(),
                  notFoundPollCount: 0,
                  updatedAt: Date.now(),
                });
              }
              pending.push({
                id: c.sid,
                providerCallId: c.sid,
                fromPhone: c.from || 'Unknown caller',
                toPhone: normTo,
                provider: 'signalwire',
                receivedAt: new Date().toISOString(),
              });
            }
          }
        }
        res.json({ pending });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Pending call lookup failed.' });
      }
    },
  );

  app.post(
    '/api/calls/inbound/:providerCallId/answer',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        const baseUrl = getBaseUrl(req);
        let rec = liveCallStore.get(providerCallId);
        if (!rec) {
          res.status(410).json({ error: 'Incoming call expired or was already handled. Ask the caller to ring again.' });
          return;
        }
        if (rec.workspaceId !== req.workspace!.id || rec.ownerUserId !== req.user!.uid) {
          res.status(403).json({ error: 'This incoming call does not belong to your account.' });
          return;
        }
        if (rec.declined || rec.status === 'completed' || rec.status === 'failed') {
          res.status(410).json({ error: 'Incoming call already ended or was declined.' });
          return;
        }
        if (rec.status === 'active') {
          res.json({ ok: true, status: 'active', logId: rec.callLogId || '' });
          return;
        }

        const isPstnInbound = rec.provider !== 'local-preview';
        if (isPstnInbound && isSupabaseServerConfigured() && req.workspace?.id && req.user?.uid) {
          const minInboundCents = getCallRateCentsPerMin('cloned-live');
          const wallet = await ensureAndLoadUserWallet(
            req.workspace.id,
            req.user.uid,
            req.accessToken,
          );
          const currentBalCents = wallet?.balanceCents ?? 0;
          if (currentBalCents < minInboundCents) {
            res.status(402).json({
              error: `Insufficient prepaid balance ($${(currentBalCents / 100).toFixed(2)}). Top up your wallet before answering live calls.`,
              insufficientBalance: true,
              balanceCents: currentBalCents,
              requiredCents: minInboundCents,
            });
            return;
          }
        }

        rec.billingAccessToken = req.accessToken;
        rec.voiceMode = 'cloned-live';
        rec.updatedAt = Date.now();

      const laml = getLamlCallConfig(providerCallId);
      if (
        (rec?.provider === 'twilio' || rec?.provider === 'signalwire' || providerCallId.startsWith('CA')) &&
        laml
      ) {
        const carrierQs = laml.provider === 'signalwire' ? '?carrier=signalwire' : '';
        const sendAnswerUpdate = () =>
          fetch(
            `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
            {
              method: 'POST',
              headers: {
                Authorization: laml.authHeader,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: new URLSearchParams({
                Url: `${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(providerCallId)}${carrierQs}`,
                Method: 'POST',
              }),
            },
          );

        let ansResp = await sendAnswerUpdate();
        if (!ansResp.ok) {
          const firstErr = await ansResp.text().catch(() => '');
          console.warn(`[Inbound Answer] ${laml.label} ${providerCallId} failed (${ansResp.status}): ${firstErr.slice(0, 200)}`);
          let state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => ({
            found: false,
            mappedStatus: 'completed' as const,
            rawStatus: 'not-found',
            durationSec: 0,
            notificationSummary: '',
          }));
          if (state.found && (state.mappedStatus === 'active' || state.mappedStatus === 'ringing')) {
            await new Promise((resolve) => setTimeout(resolve, 600));
            ansResp = await sendAnswerUpdate();
            if (!ansResp.ok) {
              state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => state);
            }
          }
          if (!ansResp.ok) {
            if (state.found && (state.mappedStatus === 'active' || state.mappedStatus === 'ringing')) {
              rec.status = 'ringing';
              rec.updatedAt = Date.now();
              res.status(409).json({
                error:
                  `Caller is on ${laml.label}’s verification prompt right now. Keep this popup open and click Answer once connected.`,
              });
              return;
            }
            rec.status = 'completed';
            rec.updatedAt = Date.now();
            broadcastCallStatus(
              { providerCallId, status: 'completed', rawStatus: 'caller-hung-up', provider: laml.provider },
              rec.workspaceId,
              rec.ownerUserId,
            );
            res.status(410).json({ error: 'Caller hung up before the call could be answered.' });
            return;
          }
        }
      } else if (rec?.provider === 'telnyx' && process.env.TELNYX_API_KEY) {
        const telnyxStreamToken = signMediaStreamToken(providerCallId, 'telnyx');
        const telnyxStreamUrl = `${baseUrl.replace(/^http/i, 'ws')}/api/telnyx/media-stream?sig=${encodeURIComponent(signTelnyxStreamSecret())}&token=${encodeURIComponent(telnyxStreamToken)}`;
        rec.telnyxStreamRequestedAt = Date.now();
        const ansResp = await fetch(
          `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/answer`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              stream_url: telnyxStreamUrl,
              stream_track: 'inbound_track',
              stream_codec: 'PCMU',
              stream_bidirectional_mode: 'rtp',
              stream_bidirectional_codec: 'PCMU',
              stream_bidirectional_sampling_rate: 8000,
              stream_bidirectional_target_legs: 'self',
            }),
          },
        );
        if (!ansResp.ok) {
          rec.telnyxStreamRequestedAt = undefined;
          rec.status = 'ringing';
          rec.updatedAt = Date.now();
          const errText = await ansResp.text().catch(() => '');
          console.warn(`[Inbound Answer] Telnyx ${providerCallId} failed (${ansResp.status}): ${errText.slice(0, 260)}`);
          res.status(422).json({ error: `Call Server 1 answer error (${ansResp.status}): ${errText.slice(0, 180) || 'Call could not be answered.'}` });
          return;
        }
      }
      const answeredAt = markCallAnswered(rec);
      let inboundLogId = '';
      if (isSupabaseServerConfigured() && req.workspace?.id && req.user?.uid) {
        try {
          const staffDisplayName =
            req.workspaceMember?.display_name || req.user.displayName || req.user.email || 'Member';
          const { data: logRow } = await getSupabaseAdmin()
            .from('call_logs')
            .insert({
              workspace_id: req.workspace.id,
              user_id: req.user.uid,
              from_phone: rec?.toPhone || '',
              contact_phone: rec?.fromPhone || 'Unknown caller',
              contact_name: rec?.fromPhone || 'Incoming Caller',
              direction: 'inbound',
              status: 'active',
              voice_mode: 'cloned-live',
              script_text: '[Answered Incoming Call]',
              duration_sec: 0,
              telephony_provider: rec?.provider || 'local-preview',
              voice_provider: req.workspace.voice_provider || 'self-hosted',
              provider_call_id: providerCallId,
              estimated_cost_cents: 0,
              staff_uid: req.user.uid,
              staff_name: staffDisplayName,
            })
            .select('id')
            .single();
          inboundLogId = logRow?.id ? String(logRow.id) : '';
          if (rec && inboundLogId) rec.callLogId = inboundLogId;
        } catch {
          // non-fatal log insert
        }
      }
      if (rec && rec.provider !== 'local-preview') {
        startCallBillingMeter(providerCallId);
      }
      res.json({ ok: true, status: 'active', answeredAt, logId: inboundLogId });
      broadcastCallStatus(
        {
          providerCallId,
          status: 'active',
          answeredAt,
          provider: rec?.provider || 'local-preview',
        },
        req.workspace!.id,
        rec.ownerUserId,
      );
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to answer call.' });
    }
  });

  app.post(
    '/api/calls/inbound/:providerCallId/decline',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        const rec = liveCallStore.get(providerCallId);
        if (!rec) {
          res.status(410).json({ error: 'Incoming call expired or was already handled.' });
          return;
        }
        if (rec.workspaceId !== req.workspace!.id || rec.ownerUserId !== req.user!.uid) {
          res.status(403).json({ error: 'This incoming call does not belong to your account.' });
          return;
        }
        clearPendingRetry(rec);
        rec.declined = true;
        rec.status = 'completed';
        rec.updatedAt = Date.now();
        const laml = getLamlCallConfig(providerCallId);
        if ((rec.provider === 'twilio' || rec.provider === 'signalwire' || providerCallId.startsWith('CA')) && laml) {
          await fetch(
            `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
            {
              method: 'POST',
              headers: {
                Authorization: laml.authHeader,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: new URLSearchParams({ Status: 'completed' }),
            },
          ).catch(() => {});
        } else if (rec.provider === 'telnyx' && process.env.TELNYX_API_KEY) {
          await fetch(
            `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/reject`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ cause: 'USER_BUSY' }),
            },
          ).catch(() => {});
        }
        broadcastCallStatus(
          {
            providerCallId,
            status: 'completed',
            provider: rec.provider || 'local-preview',
          },
          req.workspace!.id,
          rec.ownerUserId,
        );
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to decline call.' });
      }
    },
  );

  app.post(
    '/api/calls/test-inbound',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    (_req: AuthedWorkspaceRequest, res) => {
      res.status(410).json({
        error: 'Simulated test inbound calls are disabled in production. Call your owned Call Server number directly to receive live inbound calls.',
      });
    },
  );

  app.post(
    '/api/calls/:providerCallId/hangup',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        if (providerCallId && providerCallId !== 'local') {
          const owns = await verifyUserOwnsCall({
            userId: req.user!.uid,
            workspaceId: req.workspace!.id,
            providerCallId,
            inMemoryOwnerId: liveCallStore.get(providerCallId)?.ownerUserId,
          });
          if (!owns) {
            res.status(403).json({ error: 'You do not have access to this call.' });
            return;
          }
        }
        const rec = liveCallStore.get(providerCallId);
        const wasAnswered = Boolean(rec?.answeredAt);
        let shouldBroadcastCompleted = false;
        if (rec) {
          clearPendingRetry(rec);
          const nextStatus: LiveCallRecord['status'] = wasAnswered ? 'completed' : 'failed';
          if (canAdvanceCallStatus(rec.status, nextStatus)) {
            rec.status = nextStatus;
            if (!wasAnswered) rec.lastRawStatus = 'canceled';
            rec.updatedAt = Date.now();
            shouldBroadcastCompleted = true;
          }
        }
        if (providerCallId && providerCallId !== 'local') {
          if (wasAnswered) {
            await finalizeCallBilling(providerCallId);
          } else {
            // Hung up while ringing / connecting — zero billing and 0s duration
            if (rec) {
              rec.billingFinalized = true;
              if (rec.billingTimer) {
                clearInterval(rec.billingTimer);
                rec.billingTimer = null;
              }
              rec.totalBilledCents = 0;
            }
            void persistCallStatusToDb(providerCallId, 'failed', 0, 0, rec?.billingAccessToken);
          }
        }
        closeTrackedMediaStream(providerCallId);
        if (providerCallId && providerCallId !== 'local') {
          const laml = getLamlCallConfig(providerCallId);
          if ((rec?.provider === 'twilio' || rec?.provider === 'signalwire' || providerCallId.startsWith('CA')) && laml) {
            await fetch(
              `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
              {
                method: 'POST',
                headers: {
                  Authorization: laml.authHeader,
                  'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: new URLSearchParams({ Status: 'completed' }),
              },
            ).catch(() => {});
          } else if ((rec?.provider === 'telnyx' || (!rec && !laml)) && process.env.TELNYX_API_KEY) {
            await fetch(`https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/hangup`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                'Content-Type': 'application/json',
              },
            }).catch(() => {});
          }
          if (shouldBroadcastCompleted) {
            broadcastCallStatus(
              {
                providerCallId,
                status: wasAnswered ? 'completed' : 'failed',
                rawStatus: wasAnswered ? 'hangup' : 'canceled',
                provider: rec?.provider || 'local-preview',
              },
              rec?.workspaceId || req.workspace?.id,
              rec?.ownerUserId || req.user?.uid,
            );
          }
        }
        res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Hangup failed.' });
    }
  });

  app.post(
    '/api/sms/send',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const { toPhone, fromNumber, contactName, body, telephonyProvider } = req.body as {
          toPhone?: string;
          fromNumber?: string;
          contactName?: string;
          body?: string;
          telephonyProvider?: string;
        };
        if (telephonyProvider !== undefined && !normalizeTelephonyProviderChoice(telephonyProvider)) {
          res.status(400).json({ error: 'Invalid telephonyProvider. Call Server is required.' });
          return;
        }
        const requestedTelephony = normalizeTelephonyProviderChoice(telephonyProvider);
        if (requestedTelephony && requestedTelephony !== 'signalwire') {
          res.status(400).json({ error: 'All phone numbers and SMS must use Call Server.' });
          return;
        }
        const effectiveRequestedTelephony: TelephonyCarrier = 'signalwire';
        let requestedFromRaw =
          typeof fromNumber === 'string' && fromNumber.trim() ? fromNumber.trim() : '';

        // Enforce per-user owned Call Server phone numbers for outbound SMS
        if (isSupabaseServerConfigured() && req.workspace?.id && req.user?.uid) {
          const ownedRes = await resolveUserOwnedNumber({
            workspaceId: req.workspace.id,
            userId: req.user.uid,
            requestedFromNumber: requestedFromRaw || undefined,
            preferredProvider: 'signalwire',
            explicitAccessToken: req.accessToken,
          });
          if (!ownedRes.ok || !ownedRes.phoneNumber) {
            res.status(ownedRes.statusCode || 422).json({
              error:
                ownedRes.error ||
                'Purchase your own Call Server phone number under Numbers & Balance before sending SMS.',
              requiresOwnedNumber: true,
            });
            return;
          }
          requestedFromRaw = ownedRes.phoneNumber;
        }

        const status = getProviderStatus(undefined, effectiveRequestedTelephony);
        const targetProvider = 'signalwire' as TelephonyCarrier;
        const requestedFromE164 = requestedFromRaw ? toE164Phone(requestedFromRaw) : '';
        const hasValidCustomFrom = Boolean(requestedFromE164 && isValidPhone(requestedFromE164));

        const referenceFrom =
          (hasValidCustomFrom ? requestedFromE164 : '') ||
          status.fromNumber ||
          process.env.TELNYX_FROM_NUMBER ||
          process.env.TWILIO_FROM_NUMBER ||
          getSignalWireConfig().fromNumber ||
          '';
        const cleanedPhone = toE164Phone(toPhone || '', referenceFrom);
        if (!isValidPhone(cleanedPhone)) {
          res.status(400).json({ error: 'Enter a valid E.164 recipient phone number.' });
          return;
        }
        if (!body || typeof body !== 'string' || !body.trim() || body.length > 1600) {
          res.status(400).json({ error: 'Message body must be 1 to 1600 characters.' });
          return;
        }

        const staffName =
          req.workspaceMember?.display_name || req.user?.displayName || req.user?.email || 'Member';
        const { costCents: smsChargeCents, segments: smsSegments } = calculateSmsCostCents(
          body,
          null,
          cleanedPhone,
        );

        const persistOutboundSms = async (params: {
          provider: string;
          providerMessageId: string;
          statusValue: string;
          costCents: number;
          fromLine?: string;
        }): Promise<string> => {
          if (!isSupabaseServerConfigured() || !req.workspace?.id || !req.user?.uid) return '';
          try {
            const { data: smsRow } = await getSupabaseAdmin()
              .from('sms_messages')
              .insert({
                workspace_id: req.workspace.id,
                owner_user_id: req.user.uid,
                from_phone: params.fromLine || requestedFromE164 || '',
                to_phone: cleanedPhone,
                contact_phone: cleanedPhone,
                contact_name: (contactName || cleanedPhone).trim().slice(0, 120),
                direction: 'outbound',
                body: body.trim().slice(0, 1600),
                status: params.statusValue,
                provider: params.provider,
                provider_message_id: params.providerMessageId,
                cost_cents: params.costCents,
                handled_by_uid: req.user.uid,
                handled_by_name: staffName,
              })
              .select('id')
              .single();
            return smsRow?.id ? String(smsRow.id) : '';
          } catch {
            return '';
          }
        };

        if (targetProvider === 'telnyx' && !(status.telnyxSmsConfigured || (status.telnyxApiKeyConfigured && hasValidCustomFrom))) {
          const missing: string[] = [];
          if (!status.telnyxApiKeyConfigured) missing.push('TELNYX_API_KEY');
          if (!status.telnyxFromNumberConfigured && !hasValidCustomFrom) missing.push('caller number');
          res.status(422).json({
            error: `Call Server 1 is missing ${missing.join(' and ')}. Complete setup or purchase a dedicated number first.`,
          });
          return;
        }
        if (targetProvider === 'twilio' && !(status.twilioConfigured || (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && hasValidCustomFrom))) {
          res.status(422).json({
            error:
              'Call Server 2 is missing required server credentials or an active phone number.',
          });
          return;
        }
        const swSmsCheck = getSignalWireConfig();
        const swSmsCredentials = Boolean(
          swSmsCheck.projectId &&
            swSmsCheck.apiToken &&
            swSmsCheck.spaceHost &&
            !swSmsCheck.invalidSpaceHost &&
            !swSmsCheck.invalidProjectIdFormat,
        );
        if (targetProvider === 'signalwire' && !swSmsCredentials) {
          res.status(422).json({
            error: `Call Server 3 is missing ${swSmsCheck.missing.join(', ')}. Complete server credentials first.`,
          });
          return;
        }
        if (targetProvider === 'signalwire' && !hasValidCustomFrom) {
          res.status(422).json({
            error: 'Purchase your own Call Server phone number under Numbers & Balance before sending SMS.',
            requiresOwnedNumber: true,
          });
          return;
        }

        // Atomic prepaid balance reservation BEFORE calling any carrier SMS API
        const smsDebitState: { current: WalletDebitResult | null } = { current: null };
        const reserveSmsBalance = async (carrierName: string): Promise<boolean> => {
          if (!isSupabaseServerConfigured() || !req.workspace?.id || !req.user?.uid) return true;
          const debit = await debitUserWallet({
            workspaceId: req.workspace.id,
            userId: req.user.uid,
            amountCents: smsChargeCents,
            eventType: 'sms',
            provider: carrierName,
            description: `Outbound SMS (${smsSegments} seg) to ${cleanedPhone}`,
            metadata: { segments: smsSegments, toPhone: cleanedPhone, fromPhone: requestedFromE164 },
            allowPartialClamp: false,
            explicitAccessToken: req.accessToken,
          });
          smsDebitState.current = debit;
          if (!debit.ok) {
            res.status(debit.insufficientBalance ? 402 : 500).json({
              error: debit.insufficientBalance
                ? `Insufficient balance (${formatCentsUsd(debit.balanceCents)}). You need ${formatCentsUsd(debit.requiredCents)} to send this SMS. Request a top-up in Numbers & Balance.`
                : debit.error || 'Could not verify prepaid balance.',
              insufficientBalance: debit.insufficientBalance,
              balanceCents: debit.balanceCents,
              requiredCents: debit.requiredCents,
            });
            return false;
          }
          return true;
        };

        const refundReservedSms = async (carrierName: string) => {
          const debit = smsDebitState.current;
          if (debit?.ok && debit.debitedCents > 0 && req.workspace?.id && req.user?.uid) {
            await refundUserWallet({
              workspaceId: req.workspace.id,
              userId: req.user.uid,
              amountCents: debit.debitedCents,
              provider: carrierName,
              description: `Refund for failed SMS to ${cleanedPhone}`,
              explicitAccessToken: req.accessToken,
            });
          }
        };

        if (
          (status.activeTelephonyProvider === 'telnyx' ||
            (targetProvider === 'telnyx' && (status.telnyxSmsConfigured || hasValidCustomFrom))) &&
          process.env.TELNYX_API_KEY
        ) {
          if (!(await reserveSmsBalance('telnyx'))) return;
          const telnyxFromE164 =
            (hasValidCustomFrom ? requestedFromE164 : '') ||
            toE164Phone(process.env.TELNYX_FROM_NUMBER || '') ||
            (process.env.TELNYX_FROM_NUMBER || '').trim();
          const smsResp = await fetch('https://api.telnyx.com/v2/messages', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              from: telnyxFromE164,
              to: cleanedPhone,
              text: body.trim(),
            }),
          });
          if (!smsResp.ok) {
            await refundReservedSms('telnyx');
            const errText = await smsResp.text();
            res.status(422).json({ error: `Call Server 1 SMS error: ${errText}` });
            return;
          }
          const smsJson = (await smsResp.json()) as { data?: { id?: string } };
          const providerMessageId = smsJson.data?.id || '';
          const smsId = await persistOutboundSms({
            provider: 'telnyx',
            providerMessageId,
            statusValue: 'sent',
            costCents: smsChargeCents,
            fromLine: telnyxFromE164,
          });
          if (smsDebitState.current) emitWalletDebitAlert(smsDebitState.current, req.workspace?.id, req.user?.uid);
          res.json({
            mode: 'pstn',
            provider: 'telnyx',
            providerMessageId,
            smsId,
            status: 'sent',
            costCents: smsChargeCents,
            walletBalanceCents: smsDebitState.current?.balanceCents,
            lowBalance: smsDebitState.current?.lowBalance,
          });
          return;
        }

        if (
          (status.activeTelephonyProvider === 'twilio' || (targetProvider === 'twilio' && hasValidCustomFrom)) &&
          process.env.TWILIO_ACCOUNT_SID &&
          process.env.TWILIO_AUTH_TOKEN
        ) {
          if (!(await reserveSmsBalance('twilio'))) return;
          const sid = process.env.TWILIO_ACCOUNT_SID;
          const authToken = process.env.TWILIO_AUTH_TOKEN;
          const twilioFromE164 =
            (hasValidCustomFrom ? requestedFromE164 : '') ||
            process.env.TWILIO_FROM_NUMBER ||
            '';
          const form = new URLSearchParams({
            To: cleanedPhone,
            From: twilioFromE164,
            Body: body.trim(),
          });
          const smsResp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: form,
          });
          if (!smsResp.ok) {
            await refundReservedSms('twilio');
            const errText = await smsResp.text();
            res.status(422).json({ error: `Call Server 2 SMS error: ${errText}` });
            return;
          }
          const smsJson = (await smsResp.json()) as { sid?: string };
          const providerMessageId = smsJson.sid || '';
          const smsId = await persistOutboundSms({
            provider: 'twilio',
            providerMessageId,
            statusValue: 'sent',
            costCents: smsChargeCents,
            fromLine: twilioFromE164,
          });
          if (smsDebitState.current) emitWalletDebitAlert(smsDebitState.current, req.workspace?.id, req.user?.uid);
          res.json({
            mode: 'pstn',
            provider: 'twilio',
            providerMessageId,
            smsId,
            status: 'sent',
            costCents: smsChargeCents,
            walletBalanceCents: smsDebitState.current?.balanceCents,
            lowBalance: smsDebitState.current?.lowBalance,
          });
          return;
        }

        if (status.activeTelephonyProvider === 'signalwire' || targetProvider === 'signalwire') {
          const sw = getSignalWireConfig();
          const swFromE164 = hasValidCustomFrom ? requestedFromE164 : '';
          if (sw.projectId && sw.apiToken && sw.spaceHost && swFromE164) {
            if (!(await reserveSmsBalance('signalwire'))) return;
            const form = new URLSearchParams({
              To: cleanedPhone,
              From: swFromE164,
              Body: body.trim(),
            });
            const smsResp = await fetch(
              `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/Messages.json`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
                  'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: form,
              },
            );
            if (!smsResp.ok) {
              await refundReservedSms('signalwire');
              const errText = await smsResp.text();
              const isAuthErr =
                smsResp.status === 401 ||
                smsResp.status === 403 ||
                /unauthorized/i.test(errText);
              const friendlyErr = isAuthErr
                ? await diagnoseSignalWireAuthError(sw, errText, 'sms')
                : `Call Server SMS error: ${errText}`;
              const failedSmsId = await persistOutboundSms({
                provider: 'signalwire',
                providerMessageId: '',
                statusValue: 'failed',
                costCents: 0,
                fromLine: swFromE164,
              });
              res.status(422).json({
                error: friendlyErr,
                smsId: failedSmsId,
                status: 'failed',
              });
              return;
            }
            const smsJson = (await smsResp.json()) as { sid?: string };
            const providerMessageId = smsJson.sid || '';
            const smsId = await persistOutboundSms({
              provider: 'signalwire',
              providerMessageId,
              statusValue: 'sent',
              costCents: smsChargeCents,
              fromLine: swFromE164,
            });
            if (smsDebitState.current) emitWalletDebitAlert(smsDebitState.current, req.workspace?.id, req.user?.uid);
            res.json({
              mode: 'pstn',
              provider: 'signalwire',
              providerMessageId,
              smsId,
              status: 'sent',
              costCents: smsChargeCents,
              walletBalanceCents: smsDebitState.current?.balanceCents,
              lowBalance: smsDebitState.current?.lowBalance,
            });
            return;
          }
        }

        res.status(422).json({
          error:
            'Call Server SMS is not configured or you do not have an active Call Server number yet. Purchase a Call Server number under Numbers & Balance first.',
        });
      } catch (err) {
        console.error('SMS send error:', err);
        res.status(500).json({ error: err instanceof Error ? err.message : 'SMS send failed.' });
      }
    },
  );

  app.post(
    '/api/sms/:smsId/retry',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const smsId = String(req.params.smsId || '').trim();
        if (!smsId || !req.workspace?.id || !req.user?.uid) {
          res.status(400).json({ error: 'Valid SMS message ID is required.' });
          return;
        }
        const admin = getSupabaseAdmin();
        const { data: existing, error: fetchErr } = await admin
          .from('sms_messages')
          .select('*')
          .eq('id', smsId)
          .eq('workspace_id', req.workspace.id)
          .or(`owner_user_id.eq.${req.user.uid},handled_by_uid.eq.${req.user.uid}`)
          .maybeSingle();

        if (fetchErr || !existing) {
          res.status(404).json({ error: 'Outbox message not found.' });
          return;
        }
        if (existing.direction !== 'outbound') {
          res.status(400).json({ error: 'Only outbound messages can be retried.' });
          return;
        }

        const cleanedPhone = toE164Phone(String(existing.to_phone || existing.contact_phone || ''));
        const bodyText = String(existing.body || '').trim();
        if (!isValidPhone(cleanedPhone) || !bodyText) {
          res.status(400).json({ error: 'Message has an invalid recipient phone number or empty body.' });
          return;
        }

        const sw = getSignalWireConfig();
        if (!sw.projectId || !sw.apiToken || !sw.spaceHost) {
          res.status(422).json({ error: 'Call Server SMS credentials are not configured.' });
          return;
        }

        const ownedResolution = await resolveUserOwnedNumber({
          workspaceId: req.workspace.id,
          userId: req.user.uid,
          requestedFromNumber: String(existing.from_phone || '').trim() || undefined,
          preferredProvider: 'signalwire',
        });
        if (!ownedResolution.ok || !ownedResolution.phoneNumber) {
          res.status(ownedResolution.statusCode || 422).json({
            error:
              ownedResolution.error ||
              'Purchase your own Call Server phone number under Numbers & Balance before retrying SMS.',
          });
          return;
        }

        const swFromE164 = toE164Phone(ownedResolution.phoneNumber);
        const { costCents: smsChargeCents, segments: smsSegments } = calculateSmsCostCents(
          bodyText,
          null,
          cleanedPhone,
        );

        const debit = await debitUserWallet({
          workspaceId: req.workspace.id,
          userId: req.user.uid,
          amountCents: smsChargeCents,
          eventType: 'sms',
          provider: 'signalwire',
          description: `SMS retry (${smsSegments} seg) to ${cleanedPhone}`,
          metadata: { toPhone: cleanedPhone, segments: smsSegments, retrySmsId: smsId },
        });
        if (!debit.ok) {
          res.status(402).json({
            error: debit.insufficientBalance
              ? `Insufficient prepaid balance (${formatCentsUsd(debit.balanceCents)}) to send this SMS (${formatCentsUsd(debit.requiredCents)}).`
              : debit.error || 'Unable to verify prepaid balance.',
            insufficientBalance: debit.insufficientBalance,
            walletBalanceCents: debit.balanceCents,
          });
          return;
        }

        const form = new URLSearchParams({
          To: cleanedPhone,
          From: swFromE164,
          Body: bodyText,
        });
        const smsResp = await fetch(
          `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/Messages.json`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: form,
          },
        );
        if (!smsResp.ok) {
          await refundUserWallet({
            workspaceId: req.workspace.id,
            userId: req.user.uid,
            amountCents: debit.debitedCents,
            provider: 'signalwire',
            description: `Refund for failed SMS retry to ${cleanedPhone}`,
          });
          const errText = await smsResp.text().catch(() => '');
          res.status(422).json({ error: `Call Server SMS error: ${errText.slice(0, 240)}` });
          return;
        }

        const smsJson = (await smsResp.json()) as { sid?: string };
        const providerMessageId = smsJson.sid || '';
        const writer = getSupabaseServiceClient() || getSupabaseAdmin();
        const { error: updErr } = await writer
          .from('sms_messages')
          .update({
            status: 'sent',
            provider: 'signalwire',
            provider_message_id: providerMessageId,
            cost_cents: smsChargeCents,
            from_phone: swFromE164,
            updated_at: new Date().toISOString(),
          })
          .eq('id', smsId)
          .eq('workspace_id', req.workspace.id);

        if (updErr) {
          await writer.from('sms_messages').insert({
            workspace_id: req.workspace.id,
            owner_user_id: req.user.uid,
            from_phone: swFromE164,
            to_phone: cleanedPhone,
            contact_phone: cleanedPhone,
            contact_name: String(existing.contact_name || cleanedPhone).slice(0, 120),
            direction: 'outbound',
            body: bodyText.slice(0, 1600),
            status: 'sent',
            provider: 'signalwire',
            provider_message_id: providerMessageId,
            cost_cents: smsChargeCents,
            handled_by_uid: req.user.uid,
            handled_by_name: String(existing.handled_by_name || req.user.displayName || 'Member'),
          });
        }

        emitWalletDebitAlert(debit, req.workspace.id, req.user.uid);
        res.json({
          ok: true,
          smsId,
          status: 'sent',
          provider: 'signalwire',
          providerMessageId,
          costCents: smsChargeCents,
          walletBalanceCents: debit.balanceCents,
          lowBalance: debit.lowBalance,
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'SMS retry failed.' });
      }
    },
  );

  app.delete(
    '/api/sms/:smsId',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const smsId = String(req.params.smsId || '').trim();
        if (!smsId || !req.workspace?.id || !req.user?.uid) {
          res.status(400).json({ error: 'Valid SMS message ID is required.' });
          return;
        }
        const reader = getSupabaseAdmin();
        const { data: ownedRow } = await reader
          .from('sms_messages')
          .select('id,owner_user_id,handled_by_uid')
          .eq('id', smsId)
          .eq('workspace_id', req.workspace.id)
          .or(`owner_user_id.eq.${req.user.uid},handled_by_uid.eq.${req.user.uid}`)
          .maybeSingle();

        if (!ownedRow) {
          res.status(404).json({ error: 'Message not found or not owned by your account.' });
          return;
        }

        const writer = getSupabaseServiceClient() || getSupabaseAdmin();
        const { error: delErr } = await writer
          .from('sms_messages')
          .delete()
          .eq('id', smsId)
          .eq('workspace_id', req.workspace.id);

        if (delErr) {
          res.status(422).json({ error: delErr.message || 'Could not delete message.' });
          return;
        }
        res.json({ ok: true, id: smsId });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Delete failed.' });
      }
    },
  );

  app.get(
    '/api/billing/balance',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (_req, res) => {
    try {
      const carriers: Record<
        string,
        {
          configured: boolean;
          balance?: string;
          currency?: string;
          availableCredit?: string;
          creditLimit?: string;
          status?: string;
          error?: string;
        }
      > = {};

      const tasks: Promise<void>[] = [];

      const telnyxKey = (process.env.TELNYX_API_KEY || '').trim();
      if (telnyxKey) {
        tasks.push(
          (async () => {
            try {
              const r = await fetch('https://api.telnyx.com/v2/balance', {
                headers: { Authorization: `Bearer ${telnyxKey}` },
                signal: AbortSignal.timeout(6000),
              });
              if (!r.ok) {
                const t = await r.text().catch(() => '');
                carriers.telnyx = {
                  configured: true,
                  error: `HTTP ${r.status}${t ? `: ${t.slice(0, 120)}` : ''}`,
                };
                return;
              }
              const json = (await r.json()) as {
                data?: {
                  balance?: string;
                  currency?: string;
                  available_credit?: string;
                  credit_limit?: string;
                };
              };
              carriers.telnyx = {
                configured: true,
                balance: json.data?.balance ?? '0.00',
                currency: json.data?.currency || 'USD',
                availableCredit: json.data?.available_credit,
                creditLimit: json.data?.credit_limit,
                status: 'connected',
              };
            } catch (err) {
              carriers.telnyx = {
                configured: true,
                error: err instanceof Error ? err.message : 'Call Server 1 balance check failed.',
              };
            }
          })(),
        );
      }

      const twilioSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
      const twilioToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
      if (twilioSid && twilioToken) {
        tasks.push(
          (async () => {
            try {
              const r = await fetch(
                `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilioSid)}/Balance.json`,
                {
                  headers: {
                    Authorization: `Basic ${Buffer.from(`${twilioSid}:${twilioToken}`).toString('base64')}`,
                  },
                  signal: AbortSignal.timeout(6000),
                },
              );
              if (!r.ok) {
                const t = await r.text().catch(() => '');
                carriers.twilio = {
                  configured: true,
                  error: `HTTP ${r.status}${t ? `: ${t.slice(0, 120)}` : ''}`,
                };
                return;
              }
              const json = (await r.json()) as { balance?: string; currency?: string };
              carriers.twilio = {
                configured: true,
                balance: json.balance ?? '0.00',
                currency: json.currency || 'USD',
                status: 'connected',
              };
            } catch (err) {
              carriers.twilio = {
                configured: true,
                error: err instanceof Error ? err.message : 'Call Server 2 balance check failed.',
              };
            }
          })(),
        );
      }

      const sw = getSignalWireConfig();
      const swPat = stripWrappingQuotes(
        process.env.SIGNALWIRE_PAT || process.env.SIGNALWIRE_PERSONAL_ACCESS_TOKEN || '',
      );
      if (sw.spaceHost && ((sw.projectId && sw.apiToken) || swPat)) {
        tasks.push(
          (async () => {
            try {
              if (swPat) {
                const patResp = await fetch(`https://${sw.spaceHost}/api/space/balance`, {
                  headers: {
                    Authorization: `Basic ${Buffer.from(`:${swPat}`).toString('base64')}`,
                  },
                  signal: AbortSignal.timeout(6000),
                }).catch(() => null);
                if (patResp?.ok) {
                  const patJson = (await patResp.json().catch(() => ({}))) as {
                    current_balance?: number | string;
                    balance_in_microdollars?: number;
                    currency?: string;
                  };
                  const parsedBal =
                    patJson.current_balance !== undefined
                      ? Number(patJson.current_balance)
                      : patJson.balance_in_microdollars !== undefined
                        ? Number(patJson.balance_in_microdollars) / 1_000_000
                        : NaN;
                  if (Number.isFinite(parsedBal)) {
                    carriers.signalwire = {
                      configured: true,
                      balance: parsedBal.toFixed(2),
                      currency: patJson.currency || 'USD',
                      status: 'connected',
                    };
                    return;
                  }
                }
              }

              if (sw.projectId && sw.apiToken) {
                const r = await fetch(
                  `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}.json`,
                  {
                    headers: {
                      Authorization: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
                    },
                    signal: AbortSignal.timeout(6000),
                  },
                );
                if (!r.ok) {
                  carriers.signalwire = {
                    configured: true,
                    error: `HTTP ${r.status}`,
                  };
                  return;
                }
                const json = (await r.json()) as { status?: string; friendly_name?: string };
                carriers.signalwire = {
                  configured: true,
                  status: json.status || 'active',
                };
              }
            } catch (err) {
              carriers.signalwire = {
                configured: true,
                error: err instanceof Error ? err.message : 'Call Server 3 account check failed.',
              };
            }
          })(),
        );
      }

      await Promise.all(tasks);
      res.json({ carriers, fetchedAt: new Date().toISOString() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Balance lookup failed.' });
    }
  });

  app.get(
    '/api/numbers/search',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req, res) => {
    try {
      const requestedProvider = normalizeTelephonyProviderChoice(req.query.provider);
      if (req.query.provider && requestedProvider !== 'signalwire') {
        res.status(400).json({ error: 'Only Call Server phone numbers are supported.' });
        return;
      }
      const carrier = 'signalwire' as TelephonyCarrier;
      const countryRaw = typeof req.query.country === 'string' ? req.query.country.trim().toUpperCase() : 'US';
      const country = /^[A-Z]{2}$/.test(countryRaw) ? countryRaw : 'US';
      const areaCode = typeof req.query.areaCode === 'string' ? req.query.areaCode.replace(/\D/g, '').slice(0, 6) : '';
      const regionRaw = typeof req.query.region === 'string' ? req.query.region.trim().toUpperCase() : '';
      const stateRegion = /^[A-Z]{2}$/.test(regionRaw) ? regionRaw : '';
      const numberTypeRaw = typeof req.query.numberType === 'string' ? req.query.numberType.trim().toLowerCase() : 'local';
      const numberType: 'local' | 'tollfree' = numberTypeRaw === 'tollfree' || numberTypeRaw === 'toll_free' ? 'tollfree' : 'local';
      const contains = typeof req.query.contains === 'string' ? req.query.contains.replace(/[^A-Za-z0-9*]/g, '').slice(0, 12) : '';

      const formatRegionLabel = (city?: string, stateOrRegion?: string) => {
        const parts = [city?.trim(), stateOrRegion?.trim()].filter(Boolean) as string[];
        if (parts.length === 0) return country;
        if (parts.length === 1 && parts[0].length === 2 && country) {
          return `${parts[0]}, ${country}`;
        }
        return parts.join(', ');
      };

      const diversifyByRegion = <T extends { phoneNumber: string; region: string }>(items: T[], maxItems = 12): T[] => {
        if (items.length <= maxItems) return items;
        const buckets = new Map<string, T[]>();
        for (const item of items) {
          const key = item.region || 'other';
          const list = buckets.get(key) || [];
          list.push(item);
          buckets.set(key, list);
        }
        const out: T[] = [];
        const seen = new Set<string>();
        let added = true;
        while (out.length < maxItems && added) {
          added = false;
          for (const list of buckets.values()) {
            const next = list.shift();
            if (next && !seen.has(next.phoneNumber)) {
              seen.add(next.phoneNumber);
              out.push(next);
              added = true;
              if (out.length >= maxItems) break;
            }
          }
        }
        return out;
      };

      if (carrier === 'telnyx') {
        const apiKey = (process.env.TELNYX_API_KEY || '').trim();
        if (!apiKey) {
          res.status(422).json({ error: 'Call Server 1 credentials are not configured.' });
          return;
        }
        const qs = new URLSearchParams({
          'filter[country_code]': country,
          'filter[limit]': '20',
          'filter[phone_number_type]': numberType === 'tollfree' ? 'toll_free' : 'local',
        });
        qs.append('filter[features][]', 'voice');
        qs.append('filter[features][]', 'sms');
        if (areaCode) qs.set('filter[national_destination_code]', areaCode);
        if (stateRegion && numberType === 'local' && (country === 'US' || country === 'CA')) {
          qs.set('filter[administrative_area]', stateRegion);
        }
        if (contains) qs.set('filter[phone_number][contains]', contains);
        const r = await fetch(`https://api.telnyx.com/v2/available_phone_numbers?${qs.toString()}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(9000),
        });
        if (!r.ok) {
          const errText = await r.text().catch(() => '');
          res.status(422).json({ error: `Call Server 1 number search failed (${r.status}): ${errText.slice(0, 220)}` });
          return;
        }
        const json = (await r.json()) as {
          data?: Array<{
            phone_number?: string;
            region_information?: Array<{ region_name?: string; region_type?: string }>;
            cost_information?: { monthly_cost?: string; upfront_cost?: string; currency?: string };
            features?: Array<{ name?: string }>;
          }>;
        };
        const rawResults = (json.data || [])
          .filter((item) => item.phone_number)
          .map((item) => {
            const monthlyDollars = Number(item.cost_information?.monthly_cost || '1.00') || 1.0;
            const upfrontDollars = Number(item.cost_information?.upfront_cost || '0') || 0;
            const regions = (item.region_information || [])
              .map((ri) => ri.region_name)
              .filter(Boolean);
            const featNames = new Set((item.features || []).map((f) => f.name || ''));
            return {
              phoneNumber: item.phone_number!,
              region: regions.slice(0, 2).join(', ') || country,
              provider: 'telnyx' as const,
              monthlyCostCents: Math.max(0, Math.round(monthlyDollars * 100)),
              upfrontCostCents: Math.max(0, Math.round(upfrontDollars * 100)),
              voiceEnabled: featNames.size === 0 || featNames.has('voice'),
              smsEnabled: featNames.size === 0 || featNames.has('sms'),
            };
          });
        const results = !areaCode && !stateRegion ? diversifyByRegion(rawResults, 12) : rawResults.slice(0, 12);
        res.json({ provider: 'telnyx', country, results });
        return;
      }

      if (carrier === 'twilio') {
        const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
        const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
        if (!sid || !token) {
          res.status(422).json({ error: 'Call Server 2 credentials are not configured.' });
          return;
        }
        const authHeader = `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;
        const endpointKind = numberType === 'tollfree' ? 'TollFree' : 'Local';
        const qs = new URLSearchParams({ PageSize: '20', VoiceEnabled: 'true', SmsEnabled: 'true' });
        if (areaCode) qs.set('AreaCode', areaCode);
        if (stateRegion && numberType === 'local' && (country === 'US' || country === 'CA')) {
          qs.set('InRegion', stateRegion);
        }
        if (contains) qs.set('Contains', contains);
        const [numResp, priceResp] = await Promise.all([
          fetch(
            `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/AvailablePhoneNumbers/${encodeURIComponent(country)}/${endpointKind}.json?${qs.toString()}`,
            { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(9000) },
          ),
          fetch(
            `https://pricing.twilio.com/v1/PhoneNumbers/Countries/${encodeURIComponent(country)}`,
            { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(4000) },
          ).catch(() => null),
        ]);
        if (!numResp.ok) {
          const errText = await numResp.text().catch(() => '');
          res.status(422).json({ error: `Call Server 2 number search failed (${numResp.status}): ${errText.slice(0, 220)}` });
          return;
        }
        let localMonthlyCents = country === 'US' || country === 'CA' ? 115 : 200;
        if (priceResp?.ok) {
          try {
            const pj = (await priceResp.json()) as {
              phone_number_prices?: Array<{ number_type?: string; current_price?: string }>;
            };
            const targetPriceType = numberType === 'tollfree' ? 'toll free' : 'local';
            const localPrice = pj.phone_number_prices?.find((p) => p.number_type === targetPriceType);
            if (localPrice?.current_price) {
              localMonthlyCents = Math.max(0, Math.round(Number(localPrice.current_price) * 100));
            }
          } catch {
            // keep default estimate
          }
        }
        const json = (await numResp.json()) as {
          available_phone_numbers?: Array<{
            phone_number?: string;
            locality?: string;
            region?: string;
            capabilities?: { voice?: boolean; SMS?: boolean; sms?: boolean };
          }>;
        };
        const rawResults = (json.available_phone_numbers || [])
          .filter((item) => item.phone_number)
          .map((item) => ({
            phoneNumber: item.phone_number!,
            region: formatRegionLabel(item.locality, item.region),
            provider: 'twilio' as const,
            monthlyCostCents: localMonthlyCents,
            upfrontCostCents: 0,
            voiceEnabled: item.capabilities?.voice !== false,
            smsEnabled: item.capabilities?.SMS !== false && item.capabilities?.sms !== false,
          }));
        const results = !areaCode && !stateRegion ? diversifyByRegion(rawResults, 12) : rawResults.slice(0, 12);
        res.json({ provider: 'twilio', country, results });
        return;
      }

      if (carrier === 'signalwire') {
        const sw = getSignalWireConfig();
        if (!sw.projectId || !sw.apiToken || !sw.spaceHost) {
          res.status(422).json({ error: 'Call Server 3 credentials are missing.' });
          return;
        }
        const authHeader = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;
        const COUNTRY_DIAL_PREFIX: Record<string, string> = {
          US: '+1',
          CA: '+1',
          GB: '+44',
          AU: '+61',
        };
        const COUNTRY_LABELS: Record<string, string> = {
          US: 'United States',
          CA: 'Canada',
          GB: 'United Kingdom',
          AU: 'Australia',
        };
        const expectedPrefix = COUNTRY_DIAL_PREFIX[country] || '';
        const isNanpa = country === 'US' || country === 'CA';
        const cleanedIntlArea = !isNanpa && areaCode ? areaCode.replace(/^0+/, '') : areaCode;

        const matchesExpectedCountry = (phone: string): boolean => {
          const normalized = toE164Phone(phone);
          if (!normalized) return false;
          if (expectedPrefix) {
            return normalized.startsWith(expectedPrefix);
          }
          return true;
        };

        const fetchSignalWireLaml = async (
          lamlKindOverride: 'Local' | 'TollFree' | 'National' | 'Mobile',
          inRegion?: string,
          pageSize = '24',
        ) => {
          const lamlQs = new URLSearchParams({ PageSize: pageSize });
          if (isNanpa) {
            if (areaCode) lamlQs.set('AreaCode', areaCode);
            if (inRegion && numberType === 'local') {
              lamlQs.set('InRegion', inRegion);
            }
            if (contains) lamlQs.set('Contains', contains);
          } else {
            // For UK (GB) and AU (AU), LaML AreaCode is NANPA-only; use Contains prefix matching
            if (cleanedIntlArea && !contains) {
              lamlQs.set('Contains', `${expectedPrefix}${cleanedIntlArea}*`);
            } else if (contains) {
              lamlQs.set('Contains', contains);
            }
          }
          return fetch(
            `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/AvailablePhoneNumbers/${encodeURIComponent(country)}/${lamlKindOverride}.json?${lamlQs.toString()}`,
            { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(8000) },
          ).catch(() => null);
        };

        type SwNumberResult = {
          phoneNumber: string;
          region: string;
          provider: 'signalwire';
          monthlyCostCents: number;
          upfrontCostCents: number;
          voiceEnabled: boolean;
          smsEnabled: boolean;
        };

        const mapLamlPayload = (json: {
          available_phone_numbers?: Array<{
            phone_number?: string;
            locality?: string;
            region?: string;
            capabilities?: { voice?: boolean; sms?: boolean; SMS?: boolean };
          }>;
        }): SwNumberResult[] =>
          (json.available_phone_numbers || [])
            .filter((item) => item.phone_number && matchesExpectedCountry(item.phone_number))
            .map((item) => ({
              phoneNumber: toE164Phone(item.phone_number!) || item.phone_number!,
              region:
                formatRegionLabel(item.locality, item.region) !== 'General'
                  ? formatRegionLabel(item.locality, item.region)
                  : COUNTRY_LABELS[country] || country,
              provider: 'signalwire' as const,
              monthlyCostCents: computeSignalWireNumberPriceCents(item.phone_number!, numberType),
              upfrontCostCents: 0,
              voiceEnabled: item.capabilities?.voice !== false,
              smsEnabled: item.capabilities?.SMS !== false && item.capabilities?.sms !== false,
            }));

        const dedupeByPhone = (items: SwNumberResult[]): SwNumberResult[] => {
          const seen = new Set<string>();
          const out: SwNumberResult[] = [];
          for (const item of items) {
            if (!seen.has(item.phoneNumber)) {
              seen.add(item.phoneNumber);
              out.push(item);
            }
          }
          return out;
        };

        // 1. Try LaML compatibility inventory first (supports ISO country path US/CA/GB/AU)
        const primaryLamlKind: 'Local' | 'TollFree' = numberType === 'tollfree' ? 'TollFree' : 'Local';
        const lamlResp = await fetchSignalWireLaml(
          primaryLamlKind,
          isNanpa ? stateRegion || undefined : undefined,
          !areaCode && !stateRegion ? '36' : '20',
        );
        let lamlResults: SwNumberResult[] = [];
        if (lamlResp?.ok) {
          const json = (await lamlResp.json()) as {
            available_phone_numbers?: Array<{
              phone_number?: string;
              locality?: string;
              region?: string;
              capabilities?: { voice?: boolean; sms?: boolean; SMS?: boolean };
            }>;
          };
          lamlResults = mapLamlPayload(json);
        }

        // For UK (GB) and Australia (AU), local numbers are often listed under Local, National, or Mobile in LaML
        if (!isNanpa && numberType === 'local' && lamlResults.length < 6) {
          const [nationalResp, mobileResp] = await Promise.all([
            fetchSignalWireLaml('National', undefined, '16'),
            fetchSignalWireLaml('Mobile', undefined, '16'),
          ]);
          const extraBatches: SwNumberResult[] = [];
          if (nationalResp?.ok) {
            extraBatches.push(...mapLamlPayload((await nationalResp.json()) as never));
          }
          if (mobileResp?.ok) {
            extraBatches.push(...mapLamlPayload((await mobileResp.json()) as never));
          }
          lamlResults = dedupeByPhone([...lamlResults, ...extraBatches]);
        }

        // SignalWire unfiltered US Local searches often sort CA numbers first; pull NY/TX/FL/IL samples when unfiltered
        if (
          lamlResults.length > 0 &&
          country === 'US' &&
          numberType === 'local' &&
          !areaCode &&
          !stateRegion
        ) {
          const uniqueRegions = new Set(lamlResults.map((r) => r.region));
          if (uniqueRegions.size <= 1) {
            const extraStates = ['NY', 'TX', 'FL', 'IL'];
            const extraResps = await Promise.all(
              extraStates.map((st) =>
                fetchSignalWireLaml('Local', st, '4')
                  .then(async (r) => (r?.ok ? mapLamlPayload((await r.json()) as never) : []))
                  .catch(() => [] as SwNumberResult[]),
              ),
            );
            const merged = [...lamlResults];
            for (const batch of extraResps) {
              merged.push(...batch);
            }
            lamlResults = diversifyByRegion(merged, 12);
          } else {
            lamlResults = diversifyByRegion(lamlResults, 12);
          }
        }

        if (lamlResults.length > 0) {
          res.json({ provider: 'signalwire', country, results: lamlResults.slice(0, 12) });
          return;
        }

        // 2. Fallback to native Relay REST inventory — strictly scoped by country dialing prefix so +1 US numbers NEVER leak into UK/AU!
        const fetchSignalWireRelay = async (regionFilter?: string, maxRes = '30') => {
          const relayQs = new URLSearchParams({
            max_results: maxRes,
            number_type: numberType,
          });
          if (isNanpa) {
            if (areaCode) relayQs.set('areacode', areaCode);
            if (regionFilter && numberType === 'local') relayQs.set('region', regionFilter);
            if (contains) relayQs.set('contains', contains);
          } else {
            // Relay REST defaults to US unless starts_with is explicitly restricted to +44 / +61
            relayQs.set('starts_with', `${expectedPrefix}${cleanedIntlArea || ''}`);
            if (contains) relayQs.set('contains', contains);
          }
          return fetch(
            `https://${sw.spaceHost}/api/relay/rest/phone_numbers/search?${relayQs.toString()}`,
            { headers: { Authorization: authHeader, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) },
          );
        };

        const mapRelayPayload = (relayJson: {
          data?: Array<{
            e164?: string;
            phone_number?: string;
            region?: string;
            city?: string;
            state?: string;
            rate_center?: string;
            capabilities?: string[];
          }>;
        }): SwNumberResult[] =>
          (relayJson.data || [])
            .filter((item) => {
              const rawPhone = item.e164 || item.phone_number || '';
              return Boolean(rawPhone) && matchesExpectedCountry(rawPhone);
            })
            .map((item) => {
              const caps = Array.isArray(item.capabilities) ? new Set(item.capabilities) : null;
              const rawPhone = (item.e164 || item.phone_number)!;
              const phone = toE164Phone(rawPhone) || rawPhone;
              const formattedRegion = formatRegionLabel(item.city || item.rate_center, item.state || item.region);
              return {
                phoneNumber: phone,
                region:
                  formattedRegion !== 'General' ? formattedRegion : COUNTRY_LABELS[country] || country,
                provider: 'signalwire' as const,
                monthlyCostCents: computeSignalWireNumberPriceCents(phone, numberType),
                upfrontCostCents: 0,
                voiceEnabled: !caps || caps.has('voice'),
                smsEnabled: !caps || caps.has('sms'),
              };
            });

        // For CA without areaCode/region, avoid Relay REST fallback which defaults to US (+1)
        const shouldQueryRelay =
          country === 'US' ||
          !isNanpa ||
          (country === 'CA' && Boolean(areaCode || stateRegion));

        let results: SwNumberResult[] = [];
        if (shouldQueryRelay) {
          const relayResp = await fetchSignalWireRelay(
            isNanpa ? stateRegion || undefined : undefined,
            !areaCode && !stateRegion ? '36' : '20',
          );
          if (!relayResp.ok) {
            const errText = await relayResp.text().catch(() => '');
            if (
              relayResp.status === 402 ||
              relayResp.status === 403 ||
              lamlResp?.status === 402 ||
              lamlResp?.status === 403
            ) {
              res.status(422).json({
                error:
                  'Call Server 3 number inventory requires an active upgraded billing plan and Numbers scope on your API token.',
              });
              return;
            }
            if (!isNanpa) {
              // Return a clean empty international inventory message instead of a confusing 422
              res.json({
                provider: 'signalwire',
                country,
                results: [],
                message: `No ${COUNTRY_LABELS[country] || country} (${expectedPrefix}) numbers are currently available on Call Server for this search. Verify that international numbers and ${COUNTRY_LABELS[country] || country} geographic permissions are enabled on your Call Server account.`,
              });
              return;
            }
            res.status(422).json({
              error: `Call Server 3 number search failed (${relayResp.status}): ${errText.slice(0, 220)}`,
            });
            return;
          }
          const relayJson = (await relayResp.json()) as {
            data?: Array<{
              e164?: string;
              phone_number?: string;
              region?: string;
              city?: string;
              state?: string;
              rate_center?: string;
              capabilities?: string[];
            }>;
          };
          results = mapRelayPayload(relayJson);
        }

        if (
          results.length > 0 &&
          country === 'US' &&
          numberType === 'local' &&
          !areaCode &&
          !stateRegion
        ) {
          const uniqueRegions = new Set(results.map((r) => r.region));
          if (uniqueRegions.size <= 1) {
            const extraStates = ['NY', 'TX', 'FL', 'IL'];
            const extraResps = await Promise.all(
              extraStates.map((st) =>
                fetchSignalWireRelay(st, '4')
                  .then(async (r) => (r.ok ? mapRelayPayload((await r.json()) as never) : []))
                  .catch(() => [] as SwNumberResult[]),
              ),
            );
            const merged = [...results];
            for (const batch of extraResps) {
              merged.push(...batch);
            }
            results = diversifyByRegion(merged, 12);
          } else {
            results = diversifyByRegion(results, 12);
          }
        }

        if (results.length === 0 && !isNanpa) {
          res.json({
            provider: 'signalwire',
            country,
            results: [],
            message: `No ${COUNTRY_LABELS[country] || country} (${expectedPrefix}) numbers were returned by Call Server${cleanedIntlArea ? ` for area code ${cleanedIntlArea}` : ''}. Try clearing filters, or enable ${COUNTRY_LABELS[country] || country} international inventory on your Call Server account.`,
          });
          return;
        }

        res.json({ provider: 'signalwire', country, results: results.slice(0, 12) });
        return;
      }

      res.status(400).json({ error: 'Unsupported call server.' });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Number search failed.' });
    }
  });

  app.post(
    '/api/numbers/buy',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const { phoneNumber, provider, friendlyName } = req.body as {
          phoneNumber?: string;
          provider?: string;
          friendlyName?: string;
        };
        const cleanedPhone = toE164Phone(phoneNumber || '');
        if (!isValidPhone(cleanedPhone)) {
          res.status(400).json({ error: 'Enter a valid E.164 phone number to purchase.' });
          return;
        }
        if (provider !== undefined && normalizeTelephonyProviderChoice(provider) !== 'signalwire') {
          res.status(400).json({ error: 'All phone numbers must be purchased through Call Server.' });
          return;
        }
        const chosenProvider = 'signalwire' as TelephonyCarrier;
        const baseUrl = getBaseUrl(req);
        const safeLabel = typeof friendlyName === 'string' && friendlyName.trim()
          ? friendlyName.trim().slice(0, 80)
          : `Kall ${cleanedPhone}`;
        const hasPublicHttps =
          baseUrl.startsWith('https://') &&
          !baseUrl.includes('localhost') &&
          !baseUrl.includes('127.') &&
          !baseUrl.includes('ais-dev-');

        // Prevent purchasing or claiming a number already active for another user
        if (isSupabaseServerConfigured()) {
          const { data: existingActive } = await getSupabaseAdmin()
            .from('phone_numbers')
            .select('id, owner_user_id')
            .eq('phone_number', cleanedPhone)
            .eq('status', 'active')
            .maybeSingle();
          if (existingActive) {
            res.status(409).json({ error: 'That phone number is already owned by an active account.' });
            return;
          }
        }

        // Compute purchase price strictly on the server ($2.99 for <$1 carrier cost, $4.99 for >=$1 carrier cost)
        const purchaseCostCents = computeSignalWireNumberPriceCents(cleanedPhone);

        // Enforce that user has topped up their account before allowing any number purchase
        let numberDebit: WalletDebitResult | null = null;
        if (isSupabaseServerConfigured() && req.workspace?.id && req.user?.uid) {
          const wallet = await ensureAndLoadUserWallet(
            req.workspace.id,
            req.user.uid,
            req.accessToken,
          );
          if (!wallet || wallet.totalToppedUpCents <= 0) {
            res.status(402).json({
              error: `You must top up your account before buying a phone number (${formatCentsUsd(purchaseCostCents)}). Request a top-up in Numbers & Balance first.`,
              requiresTopup: true,
              insufficientBalance: true,
              balanceCents: wallet?.balanceCents ?? 0,
              requiredCents: purchaseCostCents,
            });
            return;
          }

          // Atomically reserve/debit purchase cost from user's prepaid balance BEFORE calling SignalWire buy API
          numberDebit = await debitUserWallet({
            workspaceId: req.workspace.id,
            userId: req.user.uid,
            amountCents: purchaseCostCents,
            eventType: 'number_purchase',
            provider: chosenProvider,
            referenceId: cleanedPhone,
            description: `Purchased Call Server number ${cleanedPhone}`,
            metadata: { phoneNumber: cleanedPhone, provider: chosenProvider },
            allowPartialClamp: false,
            explicitAccessToken: req.accessToken,
          });
          if (!numberDebit.ok) {
            res.status(numberDebit.insufficientBalance ? 402 : 500).json({
              error: numberDebit.insufficientBalance
                ? `Insufficient balance (${formatCentsUsd(numberDebit.balanceCents)}). You need ${formatCentsUsd(numberDebit.requiredCents)} to buy ${cleanedPhone}. Request a top-up first.`
                : numberDebit.error || 'Could not verify prepaid balance for number purchase.',
              insufficientBalance: numberDebit.insufficientBalance,
              balanceCents: numberDebit.balanceCents,
              requiredCents: numberDebit.requiredCents,
            });
            return;
          }
        }

        const refundNumberPurchase = async () => {
          if (numberDebit?.ok && numberDebit.debitedCents > 0 && req.workspace?.id && req.user?.uid) {
            await refundUserWallet({
              workspaceId: req.workspace.id,
              userId: req.user.uid,
              amountCents: numberDebit.debitedCents,
              provider: chosenProvider,
              referenceId: cleanedPhone,
              description: `Refund for failed number purchase ${cleanedPhone}`,
              explicitAccessToken: req.accessToken,
            });
          }
        };

        const persistPurchasedNumber = async (params: {
          phone: string;
          label: string;
          carrier: string;
          providerNumberId: string;
          costCents: number;
          voiceEnabled: boolean;
          smsEnabled: boolean;
        }) => {
          if (!isSupabaseServerConfigured() || !req.workspace?.id || !req.user?.uid) return;
          try {
            const admin = getSupabaseAdmin();
            await admin.from('phone_numbers').insert({
              workspace_id: req.workspace.id,
              owner_user_id: req.user.uid,
              phone_number: params.phone,
              friendly_name: params.label,
              telephony_provider: params.carrier,
              provider_number_id: params.providerNumberId,
              monthly_cost_cents: params.costCents,
              status: 'active',
              voice_enabled: params.voiceEnabled,
              sms_enabled: params.smsEnabled,
              purchased_by: req.user.uid,
            });
            await admin.rpc('set_user_active_phone_number', {
              p_workspace_id: req.workspace.id,
              p_phone_number: params.phone,
              p_provider: params.carrier,
            });
            if (numberDebit) {
              emitWalletDebitAlert(numberDebit, req.workspace.id, req.user.uid);
            }
          } catch {
            // non-fatal DB persist
          }
        };

        if (chosenProvider === 'telnyx') {
          const apiKey = (process.env.TELNYX_API_KEY || '').trim();
          if (!apiKey) {
            await refundNumberPurchase();
            res.status(422).json({ error: 'Call Server 1 credentials are not configured.' });
            return;
          }
          const resolved = await resolveTelnyxConnectionId(baseUrl, true);
          const orderBody: Record<string, unknown> = {
            phone_numbers: [{ phone_number: cleanedPhone }],
          };
          if (resolved.connectionId) {
            orderBody.connection_id = resolved.connectionId;
          }
          const orderResp = await fetch('https://api.telnyx.com/v2/number_orders', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(orderBody),
          });
          if (!orderResp.ok) {
            await refundNumberPurchase();
            const errText = await orderResp.text().catch(() => '');
            res.status(422).json({ error: `Call Server 1 purchase error (${orderResp.status}): ${errText.slice(0, 240)}` });
            return;
          }
          const orderJson = (await orderResp.json()) as {
            data?: { id?: string; phone_numbers?: Array<{ id?: string; phone_number?: string }> };
          };
          let providerNumberId = orderJson.data?.phone_numbers?.[0]?.id || orderJson.data?.id || '';
          try {
            const lookup = await fetch(
              `https://api.telnyx.com/v2/phone_numbers?filter[phone_number]=${encodeURIComponent(cleanedPhone)}`,
              { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(4000) },
            );
            if (lookup.ok) {
              const lJson = (await lookup.json()) as { data?: Array<{ id?: string; connection_id?: string }> };
              const foundId = lJson.data?.[0]?.id;
              if (foundId) {
                providerNumberId = foundId;
                if (resolved.connectionId && lJson.data?.[0]?.connection_id !== resolved.connectionId) {
                  await fetch(`https://api.telnyx.com/v2/phone_numbers/${encodeURIComponent(foundId)}`, {
                    method: 'PATCH',
                    headers: {
                      Authorization: `Bearer ${apiKey}`,
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ connection_id: resolved.connectionId }),
                  }).catch(() => {});
                }
              }
            }
          } catch {
            // non-fatal post-order connection link lookup
          }
          await persistPurchasedNumber({
            phone: cleanedPhone,
            label: safeLabel,
            carrier: 'telnyx',
            providerNumberId,
            costCents: purchaseCostCents,
            voiceEnabled: true,
            smsEnabled: true,
          });
          res.json({
            ok: true,
            phoneNumber: cleanedPhone,
            friendlyName: safeLabel,
            provider: 'telnyx',
            providerNumberId,
            monthlyCostCents: purchaseCostCents,
            voiceEnabled: true,
            smsEnabled: true,
            walletBalanceCents: numberDebit?.balanceCents,
            lowBalance: numberDebit?.lowBalance,
          });
          return;
        }

        if (chosenProvider === 'twilio') {
          const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
          const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
          if (!sid || !token) {
            await refundNumberPurchase();
            res.status(422).json({ error: 'Call Server 2 credentials are not configured.' });
            return;
          }
          const form = new URLSearchParams({
            PhoneNumber: cleanedPhone,
            FriendlyName: safeLabel,
          });
          if (hasPublicHttps) {
            form.set('VoiceUrl', `${baseUrl}/api/webhooks/twilio/call`);
            form.set('VoiceMethod', 'POST');
            form.set('SmsUrl', `${baseUrl}/api/webhooks/twilio/sms`);
            form.set('SmsMethod', 'POST');
            form.set('StatusCallback', `${baseUrl}/api/webhooks/twilio/call-status`);
          }
          const buyResp = await fetch(
            `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/IncomingPhoneNumbers.json`,
            {
              method: 'POST',
              headers: {
                Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: form,
            },
          );
          if (!buyResp.ok) {
            await refundNumberPurchase();
            const errText = await buyResp.text().catch(() => '');
            res.status(422).json({ error: `Call Server 2 purchase error (${buyResp.status}): ${errText.slice(0, 240)}` });
            return;
          }
          const buyJson = (await buyResp.json()) as {
            sid?: string;
            phone_number?: string;
            friendly_name?: string;
            capabilities?: { voice?: boolean; sms?: boolean };
          };
          const finalPhone = buyJson.phone_number || cleanedPhone;
          const finalLabel = buyJson.friendly_name || safeLabel;
          const finalId = buyJson.sid || '';
          const voiceEnabled = buyJson.capabilities?.voice !== false;
          const smsEnabled = buyJson.capabilities?.sms !== false;
          await persistPurchasedNumber({
            phone: finalPhone,
            label: finalLabel,
            carrier: 'twilio',
            providerNumberId: finalId,
            costCents: purchaseCostCents,
            voiceEnabled,
            smsEnabled,
          });
          res.json({
            ok: true,
            phoneNumber: finalPhone,
            friendlyName: finalLabel,
            provider: 'twilio',
            providerNumberId: finalId,
            monthlyCostCents: purchaseCostCents,
            voiceEnabled,
            smsEnabled,
            walletBalanceCents: numberDebit?.balanceCents,
            lowBalance: numberDebit?.lowBalance,
          });
          return;
        }

        if (chosenProvider === 'signalwire') {
          const sw = getSignalWireConfig();
          if (!sw.projectId || !sw.apiToken || !sw.spaceHost) {
            await refundNumberPurchase();
            res.status(422).json({ error: 'Call Server 3 credentials are not configured.' });
            return;
          }
          const authHeader = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;

          // 1. Try Compatibility (LaML) purchase endpoint
          const form = new URLSearchParams({
            PhoneNumber: cleanedPhone,
            FriendlyName: safeLabel,
          });
          if (hasPublicHttps) {
            form.set('VoiceUrl', `${baseUrl}/api/webhooks/signalwire/call`);
            form.set('VoiceMethod', 'POST');
            form.set('SmsUrl', `${baseUrl}/api/webhooks/signalwire/sms`);
            form.set('SmsMethod', 'POST');
            form.set('StatusCallback', `${baseUrl}/api/webhooks/signalwire/call-status`);
          }
          const lamlBuyResp = await fetch(
            `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/IncomingPhoneNumbers.json`,
            {
              method: 'POST',
              headers: {
                Authorization: authHeader,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: form,
            },
          ).catch(() => null);

          if (lamlBuyResp?.ok) {
            const buyJson = (await lamlBuyResp.json()) as {
              sid?: string;
              phone_number?: string;
              friendly_name?: string;
            };
            const finalPhone = buyJson.phone_number || cleanedPhone;
            const finalLabel = buyJson.friendly_name || safeLabel;
            const finalId = buyJson.sid || '';
            await persistPurchasedNumber({
              phone: finalPhone,
              label: finalLabel,
              carrier: 'signalwire',
              providerNumberId: finalId,
              costCents: purchaseCostCents,
              voiceEnabled: true,
              smsEnabled: true,
            });
            res.json({
              ok: true,
              phoneNumber: finalPhone,
              friendlyName: finalLabel,
              provider: 'signalwire',
              providerNumberId: finalId,
              monthlyCostCents: purchaseCostCents,
              voiceEnabled: true,
              smsEnabled: true,
              walletBalanceCents: numberDebit?.balanceCents,
              lowBalance: numberDebit?.lowBalance,
            });
            return;
          }

          const lamlErrText = lamlBuyResp ? await lamlBuyResp.text().catch(() => '') : '';

          // 2. Fallback to native Relay REST number purchase + LaML webhook binding
          const relayBuyResp = await fetch(
            `https://${sw.spaceHost}/api/relay/rest/phone_numbers`,
            {
              method: 'POST',
              headers: {
                Authorization: authHeader,
                'Content-Type': 'application/json',
                Accept: 'application/json',
              },
              body: JSON.stringify({ number: cleanedPhone }),
            },
          );
          if (!relayBuyResp.ok) {
            await refundNumberPurchase();
            const relayErrText = await relayBuyResp.text().catch(() => '');
            if (
              relayBuyResp.status === 402 ||
              relayBuyResp.status === 403 ||
              lamlBuyResp?.status === 402 ||
              lamlBuyResp?.status === 403
            ) {
              res.status(422).json({
                error:
                  'Call Server 3 requires an upgraded billing plan and Numbers scope on the API token before purchasing numbers.',
              });
              return;
            }
            const detail = relayErrText || lamlErrText;
            res.status(422).json({
              error: `Call Server 3 purchase error (${relayBuyResp.status}): ${detail.slice(0, 240)}`,
            });
            return;
          }

          const relayJson = (await relayBuyResp.json()) as {
            id?: string;
            number?: string;
            name?: string;
          };
          const purchasedId = relayJson.id || '';
          if (purchasedId) {
            const updatePayload: Record<string, string> = { name: safeLabel };
            if (hasPublicHttps) {
              updatePayload.call_handler = 'laml_webhooks';
              updatePayload.call_laml_webhook_url = `${baseUrl}/api/webhooks/signalwire/call`;
              updatePayload.message_handler = 'laml_webhooks';
              updatePayload.message_laml_webhook_url = `${baseUrl}/api/webhooks/signalwire/sms`;
            }
            await fetch(
              `https://${sw.spaceHost}/api/relay/rest/phone_numbers/${encodeURIComponent(purchasedId)}`,
              {
                method: 'PUT',
                headers: {
                  Authorization: authHeader,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify(updatePayload),
              },
            ).catch(() => {});
          }

          const finalPhone = relayJson.number || cleanedPhone;
          const finalLabel = relayJson.name || safeLabel;
          await persistPurchasedNumber({
            phone: finalPhone,
            label: finalLabel,
            carrier: 'signalwire',
            providerNumberId: purchasedId,
            costCents: purchaseCostCents,
            voiceEnabled: true,
            smsEnabled: true,
          });
          res.json({
            ok: true,
            phoneNumber: finalPhone,
            friendlyName: finalLabel,
            provider: 'signalwire',
            providerNumberId: purchasedId,
            monthlyCostCents: purchaseCostCents,
            voiceEnabled: true,
            smsEnabled: true,
            walletBalanceCents: numberDebit?.balanceCents,
            lowBalance: numberDebit?.lowBalance,
          });
          return;
        }

        await refundNumberPurchase();
        res.status(400).json({ error: 'Unsupported call server.' });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Number purchase failed.' });
      }
    },
  );

  app.get(
    '/api/numbers/owned',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (_req, res) => {
    try {
      const owned: Array<{
        phoneNumber: string;
        friendlyName: string;
        provider: TelephonyCarrier;
        providerNumberId: string;
        voiceEnabled: boolean;
        smsEnabled: boolean;
      }> = [];
      const seenNumbers = new Set<string>();
      const pushOwned = (entry: (typeof owned)[number]) => {
        const key = `${entry.provider}:${entry.phoneNumber}`;
        if (!entry.phoneNumber || seenNumbers.has(key)) return;
        seenNumbers.add(key);
        owned.push(entry);
      };
      const tasks: Promise<void>[] = [];

      // SignalWire-only carrier number inventory
      const sw = getSignalWireConfig();
      if (sw.projectId && sw.apiToken && sw.spaceHost) {
        const swAuth = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;
        tasks.push(
          fetch(
            `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/IncomingPhoneNumbers.json?PageSize=25`,
            {
              headers: { Authorization: swAuth },
              signal: AbortSignal.timeout(5000),
            },
          )
            .then(async (r) => {
              if (!r.ok) return;
              const j = (await r.json()) as {
                incoming_phone_numbers?: Array<{
                  sid?: string;
                  phone_number?: string;
                  friendly_name?: string;
                }>;
              };
              for (const n of j.incoming_phone_numbers || []) {
                if (n.phone_number) {
                  pushOwned({
                    phoneNumber: n.phone_number,
                    friendlyName: n.friendly_name || n.phone_number,
                    provider: 'signalwire',
                    providerNumberId: n.sid || '',
                    voiceEnabled: true,
                    smsEnabled: true,
                  });
                }
              }
            })
            .catch(() => {}),
        );
        tasks.push(
          fetch(`https://${sw.spaceHost}/api/relay/rest/phone_numbers?page_size=25`, {
            headers: { Authorization: swAuth, Accept: 'application/json' },
            signal: AbortSignal.timeout(5000),
          })
            .then(async (r) => {
              if (!r.ok) return;
              const j = (await r.json()) as {
                data?: Array<{
                  id?: string;
                  number?: string;
                  name?: string;
                  capabilities?: string[];
                }>;
              };
              for (const n of j.data || []) {
                if (n.number) {
                  const caps = Array.isArray(n.capabilities) ? new Set(n.capabilities) : null;
                  pushOwned({
                    phoneNumber: n.number,
                    friendlyName: n.name || n.number,
                    provider: 'signalwire',
                    providerNumberId: n.id || '',
                    voiceEnabled: !caps || caps.has('voice'),
                    smsEnabled: !caps || caps.has('sms'),
                  });
                }
              }
            })
            .catch(() => {}),
        );
      }

      await Promise.all(tasks);
      res.json({ numbers: owned, owned });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Could not fetch owned numbers.' });
    }
  });

  app.get(
    '/api/webhooks/stream',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    (req: AuthedWorkspaceRequest, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      res.write('event: ready\ndata: {"ok":true}\n\n');
      const client = {
        res,
        workspaceId: req.workspace!.id,
        userId: req.user!.uid,
      };
      sseClients.add(client);

      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(client);
        }
      }, 25_000);

      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(client);
      });
    },
  );

  app.post('/api/webhooks/telnyx/sms', async (req, res) => {
    const sigCheck = verifyTelnyxWebhookSignature(req as AuthedWorkspaceRequest);
    if (!sigCheck.ok) {
      console.warn(`[Telnyx SMS Webhook] Rejected (${sigCheck.reason || 'Unauthorized'})`);
      res.status(401).json({ error: sigCheck.reason || 'Unauthorized' });
      return;
    }
    const payload = req.body as {
      data?: {
        event_type?: string;
        payload?: {
          id?: string;
          from?: { phone_number?: string };
          to?: Array<{ phone_number?: string }>;
          text?: string;
          media?: Array<{ url?: string; content_type?: string }>;
        };
      };
    };
    const msg = payload?.data?.payload;
    const mediaCount = Array.isArray(msg?.media) ? msg.media.length : 0;
    const rawText = (msg?.text || '').trim();
    const resolvedBody =
      rawText ||
      (mediaCount > 0
        ? `[MMS: ${mediaCount} attachment${mediaCount === 1 ? '' : 's'}]`
        : '');
    if (payload?.data?.event_type === 'message.received' && msg?.from?.phone_number && resolvedBody) {
      const toPhone = msg.to?.[0]?.phone_number || '';
      const safeBody = resolvedBody.slice(0, 1600);
      const routed = await persistInboundSmsToDb({
        fromPhone: msg.from.phone_number,
        toPhone,
        body: safeBody,
        provider: 'telnyx',
        providerMessageId: msg.id || '',
      });
      broadcastInboundSms(
        {
          id: crypto.randomBytes(8).toString('hex'),
          fromPhone: msg.from.phone_number,
          toPhone,
          body: safeBody,
          provider: 'telnyx',
          providerMessageId: msg.id || '',
          receivedAt: new Date().toISOString(),
        },
        routed.workspaceId,
        routed.ownerUserId,
      );
    }
    res.status(200).json({ received: true });
  });

  app.all('/api/webhooks/twilio/sms', async (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && !safeCompareSecret(req.headers['x-webhook-secret'], secret)) {
      res.status(401).send('Unauthorized');
      return;
    }
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, 'twilio', baseUrl);
    if (!sigCheck.ok) {
      res.status(401).send('Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { From, To, Body, MessageSid, NumMedia } = params;
    const mediaCount = Math.max(0, Number.parseInt(String(NumMedia || '0'), 10) || 0);
    const rawBody = String(Body || '').trim();
    const resolvedBody =
      rawBody ||
      (mediaCount > 0
        ? `[MMS: ${mediaCount} attachment${mediaCount === 1 ? '' : 's'}]`
        : '');
    if (From && resolvedBody) {
      const safeBody = resolvedBody.slice(0, 1600);
      const routed = await persistInboundSmsToDb({
        fromPhone: From,
        toPhone: To || '',
        body: safeBody,
        provider: 'twilio',
        providerMessageId: MessageSid || '',
      });
      broadcastInboundSms(
        {
          id: crypto.randomBytes(8).toString('hex'),
          fromPhone: From,
          toPhone: To || '',
          body: safeBody,
          provider: 'twilio',
          providerMessageId: MessageSid || '',
          receivedAt: new Date().toISOString(),
        },
        routed.workspaceId,
        routed.ownerUserId,
      );
    }
    res.setHeader('Content-Type', 'text/xml');
    res.send('<Response></Response>');
  });

  app.post('/api/webhooks/telnyx/call', async (req, res) => {
    const sigCheck = verifyTelnyxWebhookSignature(req as AuthedWorkspaceRequest);
    if (!sigCheck.ok) {
      console.warn(`[Telnyx Call Webhook] Rejected (${sigCheck.reason || 'Unauthorized'})`);
      res.status(401).json({ error: sigCheck.reason || 'Unauthorized' });
      return;
    }
    const payload = req.body as {
      data?: {
        event_type?: string;
        payload?: {
          call_control_id?: string;
          direction?: string;
          from?: string;
          to?: string;
          hangup_cause?: string;
          sip_hangup_cause?: string;
          hangup_source?: string;
        };
      };
    };
    const eventType = payload?.data?.event_type || '';
    const call = payload?.data?.payload;
    const callId = call?.call_control_id || '';
    if (callId) {
      pruneLiveCalls();
      if ((eventType === 'call.initiated' || eventType === 'call.ringing') && call?.direction === 'incoming') {
        const existing = liveCallStore.get(callId);
        if (!existing) {
          const owner = await findNumberOwnerByPhone(call.to || '');
          liveCallStore.set(callId, {
            status: 'ringing',
            provider: 'telnyx',
            direction: 'inbound',
            fromPhone: call.from || 'Unknown caller',
            toPhone: call.to || '',
            workspaceId: owner.workspaceId,
            ownerUserId: owner.ownerUserId,
            pendingClipIds: [],
            initiatedAt: Date.now(),
            notFoundPollCount: 0,
            updatedAt: Date.now(),
          });
          broadcastIncomingCall(
            {
              id: callId,
              providerCallId: callId,
              fromPhone: call.from || 'Unknown caller',
              toPhone: call.to || '',
              provider: 'telnyx',
              receivedAt: new Date().toISOString(),
            },
            owner.workspaceId,
            owner.ownerUserId,
          );
        }
      } else if (eventType === 'call.ringing') {
        const rec = liveCallStore.get(callId);
        if (rec) {
          rec.status = 'ringing';
          rec.notFoundPollCount = 0;
          rec.lastRawStatus = eventType;
          rec.updatedAt = Date.now();
        }
        broadcastCallStatus(
          { providerCallId: callId, status: 'ringing', rawStatus: eventType, provider: 'telnyx' },
          rec?.workspaceId,
          rec?.ownerUserId,
        );
      } else if (eventType === 'call.answered') {
        const rec = liveCallStore.get(callId);
        if (rec) {
          markCallAnswered(rec);
          rec.notFoundPollCount = 0;
          rec.lastRawStatus = eventType;
          void persistCallStatusToDb(callId, 'active');
          startCallBillingMeter(callId);
          const streamAlreadyStarting = Boolean(
            rec.telnyxStreamRequestedAt && Date.now() - rec.telnyxStreamRequestedAt < 10_000,
          );
          if (process.env.TELNYX_API_KEY && !twilioLiveStreams.get(callId)?.bidirectional && !streamAlreadyStarting) {
            rec.telnyxStreamRequestedAt = Date.now();
            const baseUrl = getBaseUrl(req);
            const telnyxStreamToken = signMediaStreamToken(callId, 'telnyx');
            const telnyxStreamUrl = `${baseUrl.replace(/^http/i, 'ws')}/api/telnyx/media-stream?sig=${encodeURIComponent(signTelnyxStreamSecret())}&token=${encodeURIComponent(telnyxStreamToken)}`;
            void fetch(
              `https://api.telnyx.com/v2/calls/${encodeURIComponent(callId)}/actions/streaming_start`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  stream_url: telnyxStreamUrl,
                  stream_track: 'inbound_track',
                  stream_codec: 'PCMU',
                  stream_bidirectional_mode: 'rtp',
                  stream_bidirectional_codec: 'PCMU',
                  stream_bidirectional_sampling_rate: 8000,
                  stream_bidirectional_target_legs: 'self',
                }),
              },
            ).catch(() => {});
          }
          if (rec.pendingOpeningAudioUrl && process.env.TELNYX_API_KEY) {
            const openingUrl = rec.pendingOpeningAudioUrl;
            setTimeout(() => {
              const latestRec = liveCallStore.get(callId);
              if (
                latestRec?.pendingOpeningAudioUrl &&
                !twilioLiveStreams.get(callId)?.bidirectional &&
                process.env.TELNYX_API_KEY
              ) {
                latestRec.pendingOpeningAudioUrl = undefined;
                latestRec.pendingOpeningClipId = undefined;
                latestRec.pendingOpeningMetaToken = undefined;
                markOutboundEchoGuard(callId, 2200);
                void fetch(
                  `https://api.telnyx.com/v2/calls/${encodeURIComponent(callId)}/actions/playback_start`,
                  {
                    method: 'POST',
                    headers: {
                      Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ audio_url: openingUrl }),
                  },
                ).catch(() => {});
              }
            }, 550);
          }
        }
        broadcastCallStatus(
          { providerCallId: callId, status: 'active', rawStatus: eventType, provider: 'telnyx' },
          rec?.workspaceId,
          rec?.ownerUserId,
        );
      } else if (eventType === 'call.hangup') {
        const hangupCause = call?.hangup_cause || '';
        const sipCause = call?.sip_hangup_cause || '';
        const hangupSource = call?.hangup_source || '';
        const rawHangupDetail =
          [hangupCause || eventType, sipCause ? `SIP ${sipCause}` : '', hangupSource ? `src:${hangupSource}` : '']
            .filter(Boolean)
            .join(' · ');
        const isFailureCause =
          Boolean(hangupCause) &&
          !['normal_clearing', 'originator_cancel', 'call_ended'].includes(hangupCause.toLowerCase());
        const terminalStatus: 'completed' | 'failed' = isFailureCause ? 'failed' : 'completed';
        console.info(`[Telnyx Hangup] call=${callId} cause=${hangupCause} sip=${sipCause} source=${hangupSource}`);
        const rec = liveCallStore.get(callId);
        const shouldApply = !rec || canAdvanceCallStatus(rec.status, terminalStatus);
        if (rec && shouldApply) {
          clearPendingRetry(rec);
          rec.status = terminalStatus;
          rec.lastRawStatus = rawHangupDetail;
          if (sipCause || hangupCause) {
            rec.lastFailureDetail = rawHangupDetail;
          }
          rec.updatedAt = Date.now();
        }
        closeTrackedMediaStream(callId);
        void finalizeCallBilling(callId);
        if (shouldApply) {
          void persistCallStatusToDb(callId, terminalStatus);
          broadcastCallStatus(
            {
              providerCallId: callId,
              status: terminalStatus,
              rawStatus: rawHangupDetail,
              provider: 'telnyx',
            },
            rec?.workspaceId,
            rec?.ownerUserId,
          );
        }
      }
    }
    res.status(200).json({ received: true });
  });

  app.all('/api/webhooks/twilio/call', async (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && !safeCompareSecret(req.headers['x-webhook-secret'], secret)) {
      res.status(401).send('Unauthorized');
      return;
    }
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, 'twilio', baseUrl);
    if (!sigCheck.ok) {
      res.status(401).send('Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, From, To } = params;
    if (CallSid) {
      pruneLiveCalls();
      const existing = liveCallStore.get(CallSid);
      const owner = await findNumberOwnerByPhone(To || existing?.toPhone || '');
      const resolvedWorkspaceId = owner.workspaceId || existing?.workspaceId;
      const resolvedOwnerUserId = owner.ownerUserId || existing?.ownerUserId;
      if (!existing) {
        liveCallStore.set(CallSid, {
          status: 'ringing',
          provider: 'twilio',
          direction: 'inbound',
          fromPhone: From || 'Unknown caller',
          toPhone: To || '',
          workspaceId: resolvedWorkspaceId,
          ownerUserId: resolvedOwnerUserId,
          pendingClipIds: [],
          initiatedAt: Date.now(),
          notFoundPollCount: 0,
          updatedAt: Date.now(),
        });
      } else {
        existing.provider = 'twilio';
        existing.direction = 'inbound';
        if (From && !existing.fromPhone) existing.fromPhone = From;
        if (To && !existing.toPhone) existing.toPhone = To;
        if (!existing.workspaceId && resolvedWorkspaceId) existing.workspaceId = resolvedWorkspaceId;
        if (!existing.ownerUserId && resolvedOwnerUserId) existing.ownerUserId = resolvedOwnerUserId;
        existing.updatedAt = Date.now();
      }
      const current = liveCallStore.get(CallSid);
      if (current && current.status === 'ringing' && !current.declined) {
        broadcastIncomingCall(
          {
            id: CallSid,
            providerCallId: CallSid,
            fromPhone: From || current.fromPhone || 'Unknown caller',
            toPhone: To || current.toPhone || '',
            provider: 'twilio',
            receivedAt: new Date().toISOString(),
          },
          resolvedWorkspaceId,
          resolvedOwnerUserId,
        );
      }
      res
        .status(200)
        .type('text/xml')
        .send(
          `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/inbound-wait/${encodeURIComponent(CallSid)}`)}</Redirect></Response>`,
        );
      return;
    }
    res.status(200).type('text/xml').send('<Response><Hangup/></Response>');
  });

  app.all('/api/webhooks/twilio/call-status', (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && !safeCompareSecret(req.headers['x-webhook-secret'], secret)) {
      res.status(401).send('Unauthorized');
      return;
    }
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, 'twilio', baseUrl);
    if (!sigCheck.ok) {
      res.status(401).send('Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, CallStatus, ErrorCode, ErrorMessage, SipResponseCode, HangupCause, CallDuration } = params;
    if (CallSid && CallStatus) {
      const raw = CallStatus.toLowerCase();
      const mapped: CallStatusEvent['status'] =
        raw === 'in-progress' || raw === 'answered'
          ? 'active'
          : raw === 'completed'
            ? 'completed'
            : raw === 'busy' || raw === 'no-answer' || raw === 'failed' || raw === 'canceled'
              ? 'failed'
              : 'ringing';
      const detail = [
        raw,
        SipResponseCode ? `SIP ${SipResponseCode}` : '',
        ErrorCode ? `Err ${ErrorCode}` : '',
        ErrorMessage || HangupCause || '',
      ]
        .filter(Boolean)
        .join(' · ');
      const outcome =
        mapped === 'failed'
          ? classifyCarrierOutcome({
              rawStatus: raw,
              sipCode: SipResponseCode,
              errorCode: ErrorCode,
              detail: ErrorMessage || HangupCause || detail,
            })
          : {};
      const isTrueCarrierRinging = raw === 'ringing';
      if (mapped === 'failed' || mapped === 'completed') {
        console.info(`[Twilio Status] call=${CallSid} status=${raw} dur=${CallDuration || '0'} sip=${SipResponseCode || ''} err=${ErrorCode || ''} msg=${ErrorMessage || HangupCause || ''}`);
      }
      const rec = liveCallStore.get(CallSid);
      // Do NOT let carrier 'in-progress' webhook prematurely activate an unanswered inbound call sitting in inbound-wait
      const ignorePrematureInboundActive =
        mapped === 'active' && rec?.direction === 'inbound' && !rec.answeredAt;
      const shouldApply =
        !ignorePrematureInboundActive && (!rec || canAdvanceCallStatus(rec.status, mapped));
      if (rec) {
        rec.notFoundPollCount = 0;
        if (isTrueCarrierRinging) {
          rec.carrierRingingConfirmed = true;
        }
        if (mapped === 'completed' || mapped === 'failed') {
          clearPendingRetry(rec);
        }
        if (shouldApply) {
          if (mapped === 'active') {
            markCallAnswered(rec);
          } else {
            rec.status = mapped;
          }
          rec.lastRawStatus = detail || raw;
        }
        if (SipResponseCode) rec.lastSipCode = String(SipResponseCode);
        if (outcome.failureKind) rec.lastFailureKind = outcome.failureKind;
        if (outcome.failureReason) rec.lastFailureReason = outcome.failureReason;
        if (ErrorCode || ErrorMessage || SipResponseCode || HangupCause) {
          rec.lastFailureDetail = detail;
        }
        rec.updatedAt = Date.now();
      }
      const parsedDur = CallDuration ? Number(CallDuration) : undefined;
      if (mapped === 'active' && shouldApply) {
        startCallBillingMeter(CallSid);
      } else if (mapped === 'completed' || mapped === 'failed') {
        closeTrackedMediaStream(CallSid);
        void finalizeCallBilling(CallSid, Number.isFinite(parsedDur) ? parsedDur : undefined);
      }
      if (shouldApply) {
        const safeDur =
          rec?.answeredAt && Number.isFinite(parsedDur)
            ? parsedDur
            : mapped === 'completed' || mapped === 'failed'
              ? 0
              : undefined;
        void persistCallStatusToDb(CallSid, mapped, safeDur);
        broadcastCallStatus(
          {
            providerCallId: CallSid,
            status: mapped,
            rawStatus: detail || raw,
            provider: 'twilio',
            carrierRinging: isTrueCarrierRinging || Boolean(rec?.carrierRingingConfirmed),
            answeredAt: rec?.answeredAt,
            sipCode: SipResponseCode ? String(SipResponseCode) : undefined,
            failureKind: outcome.failureKind,
            failureReason: outcome.failureReason,
          },
          rec?.workspaceId,
          rec?.ownerUserId,
        );
      }
    }
    res.status(200).type('text/xml').send('<Response></Response>');
  });

  app.all('/api/webhooks/signalwire/sms', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, 'signalwire', baseUrl);
    if (!sigCheck.ok) {
      console.warn(`[SignalWire SMS Webhook] Rejected (${sigCheck.reason || 'Unauthorized'})`);
      res.status(401).send(sigCheck.reason || 'Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const fromPhone = toE164Phone(params.From || params.from_number || params.from || '') || params.From || params.from_number || '';
    const toPhone = toE164Phone(params.To || params.to_number || params.to || '') || params.To || params.to_number || '';
    const mediaCount = Math.max(0, Number.parseInt(String(params.NumMedia || '0'), 10) || 0);
    const bodyText =
      String(params.Body ?? params.body ?? '').trim() ||
      (mediaCount > 0
        ? `[MMS: ${mediaCount} attachment${mediaCount === 1 ? '' : 's'}]`
        : '');
    const messageSid = String(params.MessageSid || params.SmsSid || params.id || '');
    if (fromPhone && bodyText) {
      const safeBody = bodyText.slice(0, 1600);
      const routed = await persistInboundSmsToDb({
        fromPhone,
        toPhone,
        body: safeBody,
        provider: 'signalwire',
        providerMessageId: messageSid,
      });
      if (!routed.workspaceId) {
        console.warn(`[SignalWire SMS Webhook] Received inbound SMS to ${toPhone} from ${fromPhone}, but no owning user matched in phone_numbers.`);
      }
      broadcastInboundSms(
        {
          id: crypto.randomBytes(8).toString('hex'),
          fromPhone,
          toPhone,
          body: safeBody,
          provider: 'signalwire',
          providerMessageId: messageSid,
          receivedAt: new Date().toISOString(),
        },
        routed.workspaceId,
        routed.ownerUserId,
      );
    }
    res.setHeader('Content-Type', 'text/xml');
    res.send('<Response></Response>');
  });

  app.all('/api/webhooks/signalwire/call', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, 'signalwire', baseUrl);
    if (!sigCheck.ok) {
      console.warn(`[SignalWire Call Webhook] Rejected (${sigCheck.reason || 'Unauthorized'})`);
      res.status(401).send(sigCheck.reason || 'Unauthorized');
      return;
    }
    const bodyObj = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const swmlCall =
      bodyObj.call && typeof bodyObj.call === 'object'
        ? (bodyObj.call as Record<string, unknown>)
        : null;
    const params = {
      ...(req.query as Record<string, string>),
      ...(bodyObj as Record<string, string>),
    };
    const CallSid = String(
      params.CallSid || params.call_sid || params.call_id || swmlCall?.call_id || '',
    ).trim();
    const rawFrom = String(params.From || params.from || swmlCall?.from || '').trim();
    const rawTo = String(params.To || params.to || swmlCall?.to || '').trim();
    const rawChannel = String(params.Channel || params.channel || swmlCall?.type || '')
      .trim()
      .toLowerCase();
    const isWhatsAppCall =
      /^whatsapp:/i.test(rawTo) || /^whatsapp:/i.test(rawFrom) || rawChannel === 'whatsapp';
    const strippedFrom = rawFrom.replace(/^whatsapp:/i, '').trim();
    const strippedTo = rawTo.replace(/^whatsapp:/i, '').trim();
    const From = toE164Phone(strippedFrom) || strippedFrom;
    const To = toE164Phone(strippedTo) || strippedTo;
    const callChannel: 'pstn' | 'whatsapp' = isWhatsAppCall ? 'whatsapp' : 'pstn';

    if (CallSid) {
      pruneLiveCalls();
      const existing = liveCallStore.get(CallSid);
      let owner = await findNumberOwnerByPhone(To || existing?.toPhone || '');
      if ((!owner.workspaceId || !owner.ownerUserId) && isWhatsAppCall) {
        const waOwner = await resolveWorkspaceByWhatsAppDisplayPhone(To || existing?.toPhone || '');
        if (waOwner.workspaceId && waOwner.ownerUserId) {
          owner = waOwner;
        }
      }
      const resolvedWorkspaceId = owner.workspaceId || existing?.workspaceId;
      const resolvedOwnerUserId = owner.ownerUserId || existing?.ownerUserId;
      if (isWhatsAppCall) {
        console.info(
          `[SignalWire WhatsApp Voice] Inbound call ${CallSid} from ${From} to ${To} -> workspace=${resolvedWorkspaceId || 'unmatched'}`,
        );
      } else if (!resolvedWorkspaceId || !resolvedOwnerUserId) {
        console.warn(
          `[SignalWire Call Webhook] Inbound call ${CallSid} to ${To} from ${From} did not match any owned phone number${getSupabaseServiceClient() ? '.' : ' (SUPABASE_SERVICE_ROLE_KEY is missing, so RLS may hide phone_numbers; client pending poll will claim it for the verified owner).'}`,
        );
      }
      if (!existing) {
        liveCallStore.set(CallSid, {
          status: 'ringing',
          provider: 'signalwire',
          channel: callChannel,
          direction: 'inbound',
          fromPhone: From || 'Unknown caller',
          toPhone: To || '',
          workspaceId: resolvedWorkspaceId,
          ownerUserId: resolvedOwnerUserId,
          pendingClipIds: [],
          initiatedAt: Date.now(),
          notFoundPollCount: 0,
          updatedAt: Date.now(),
        });
      } else {
        existing.provider = 'signalwire';
        existing.channel = callChannel;
        existing.direction = 'inbound';
        if (From && !existing.fromPhone) existing.fromPhone = From;
        if (To && !existing.toPhone) existing.toPhone = To;
        if (!existing.workspaceId && resolvedWorkspaceId) existing.workspaceId = resolvedWorkspaceId;
        if (!existing.ownerUserId && resolvedOwnerUserId) existing.ownerUserId = resolvedOwnerUserId;
        existing.updatedAt = Date.now();
      }
      const current = liveCallStore.get(CallSid);
      if (current && current.status === 'ringing' && !current.declined) {
        broadcastIncomingCall(
          {
            id: CallSid,
            providerCallId: CallSid,
            fromPhone: From || current.fromPhone || 'Unknown caller',
            toPhone: To || current.toPhone || '',
            provider: 'signalwire',
            channel: callChannel,
            receivedAt: new Date().toISOString(),
          },
          resolvedWorkspaceId,
          resolvedOwnerUserId,
        );
      }
      res
        .status(200)
        .type('text/xml')
        .send(
          `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/inbound-wait/${encodeURIComponent(CallSid)}?carrier=signalwire`)}</Redirect></Response>`,
        );
      return;
    }
    res.status(200).type('text/xml').send('<Response><Hangup/></Response>');
  });

  app.all('/api/webhooks/signalwire/call-status', (req, res) => {
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, 'signalwire', baseUrl);
    if (!sigCheck.ok) {
      res.status(401).send(sigCheck.reason || 'Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, CallStatus, ErrorCode, ErrorMessage, SipResponseCode, HangupCause, CallDuration } = params;
    if (CallSid && CallStatus) {
      const raw = CallStatus.toLowerCase();
      const mapped: CallStatusEvent['status'] =
        raw === 'in-progress' || raw === 'answered'
          ? 'active'
          : raw === 'completed'
            ? 'completed'
            : raw === 'busy' || raw === 'no-answer' || raw === 'failed' || raw === 'canceled'
              ? 'failed'
              : 'ringing';
      const detail = [
        raw,
        SipResponseCode ? `SIP ${SipResponseCode}` : '',
        ErrorCode ? `Err ${ErrorCode}` : '',
        ErrorMessage || HangupCause || '',
      ]
        .filter(Boolean)
        .join(' · ');
      const outcome =
        mapped === 'failed'
          ? classifyCarrierOutcome({
              rawStatus: raw,
              sipCode: SipResponseCode,
              errorCode: ErrorCode,
              detail: ErrorMessage || HangupCause || detail,
            })
          : {};
      const isTrueCarrierRinging = raw === 'ringing';
      if (mapped === 'failed' || mapped === 'completed') {
        console.info(`[SignalWire Status] call=${CallSid} status=${raw} dur=${CallDuration || '0'} sip=${SipResponseCode || ''} err=${ErrorCode || ''} msg=${ErrorMessage || HangupCause || ''}`);
      }
      const rec = liveCallStore.get(CallSid);
      // Do NOT let carrier 'in-progress' webhook prematurely activate an unanswered inbound call sitting in inbound-wait
      const ignorePrematureInboundActive =
        mapped === 'active' && rec?.direction === 'inbound' && !rec.answeredAt;
      const shouldApply =
        !ignorePrematureInboundActive && (!rec || canAdvanceCallStatus(rec.status, mapped));
      if (rec) {
        rec.notFoundPollCount = 0;
        if (isTrueCarrierRinging) {
          rec.carrierRingingConfirmed = true;
        }
        if (mapped === 'completed' || mapped === 'failed') {
          clearPendingRetry(rec);
        }
        if (shouldApply) {
          if (mapped === 'active') {
            markCallAnswered(rec);
          } else {
            rec.status = mapped;
          }
          rec.lastRawStatus = detail || raw;
        }
        if (SipResponseCode) rec.lastSipCode = String(SipResponseCode);
        if (outcome.failureKind) rec.lastFailureKind = outcome.failureKind;
        if (outcome.failureReason) rec.lastFailureReason = outcome.failureReason;
        if (ErrorCode || ErrorMessage || SipResponseCode || HangupCause) {
          rec.lastFailureDetail = detail;
        }
        rec.updatedAt = Date.now();
      }
      const parsedDur = CallDuration ? Number(CallDuration) : undefined;
      if (mapped === 'active' && shouldApply) {
        startCallBillingMeter(CallSid);
      } else if (mapped === 'completed' || mapped === 'failed') {
        closeTrackedMediaStream(CallSid);
        void finalizeCallBilling(CallSid, Number.isFinite(parsedDur) ? parsedDur : undefined);
      }
      if (shouldApply) {
        const safeDur =
          rec?.answeredAt && Number.isFinite(parsedDur)
            ? parsedDur
            : mapped === 'completed' || mapped === 'failed'
              ? 0
              : undefined;
        void persistCallStatusToDb(CallSid, mapped, safeDur);
        broadcastCallStatus(
          {
            providerCallId: CallSid,
            status: mapped,
            rawStatus: detail || raw,
            provider: 'signalwire',
            carrierRinging: isTrueCarrierRinging || Boolean(rec?.carrierRingingConfirmed),
            answeredAt: rec?.answeredAt,
            sipCode: SipResponseCode ? String(SipResponseCode) : undefined,
            failureKind: outcome.failureKind,
            failureReason: outcome.failureReason,
          },
          rec?.workspaceId,
          rec?.ownerUserId,
        );
      }
    }
    res.status(200).type('text/xml').send('<Response></Response>');
  });

  app.post('/api/ai/draft', requireAuth, async (req, res) => {
    try {
      const { kind, context, ownerName } = req.body as {
        kind?: 'sms-reply' | 'call-script';
        context?: string;
        ownerName?: string;
      };
      if (!process.env.GEMINI_API_KEY) {
        res.status(500).json({ error: 'GEMINI_API_KEY is not configured.' });
        return;
      }
      if (!context || typeof context !== 'string' || !context.trim()) {
        res.status(400).json({ error: 'Context is required.' });
        return;
      }
      const prompt =
        kind === 'sms-reply'
          ? `Write a short, friendly, natural SMS reply (under 240 characters, no hashtags or emojis) on behalf of ${ownerName || 'the business owner'}. Customer message or topic: ${context.slice(0, 800)}`
          : `Write a natural, spoken phone script (2-3 short sentences, conversational and clear for text-to-speech) for ${ownerName || 'the business owner'}'s cloned voice. Call goal: ${context.slice(0, 800)}`;

      let draftText = '';
      let lastDraftErr: unknown = null;
      for (const modelName of ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const) {
        try {
          const resp = await withGeminiRetry(() =>
            ai.models.generateContent({
              model: modelName,
              contents: prompt,
            }),
          );
          draftText = (resp.text || '').trim();
          if (draftText) break;
        } catch (err) {
          lastDraftErr = err;
          if (!isTransientGeminiError(err)) throw err;
        }
      }
      if (!draftText && lastDraftErr) throw lastDraftErr;
      res.json({ draft: draftText });
    } catch (err) {
      console.error('AI draft error:', err);
      const formatted = formatFriendlyError(err, 'Draft generation failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const maybeErr = err as { status?: number; type?: string; message?: string };
    if (maybeErr?.type === 'entity.too.large' || maybeErr?.status === 413) {
      res.status(413).json({ error: 'Request payload is too large.' });
      return;
    }
    if (err instanceof SyntaxError && maybeErr?.status === 400) {
      res.status(400).json({ error: 'Malformed JSON payload.' });
      return;
    }
    const status = maybeErr?.status && maybeErr.status >= 400 && maybeErr.status < 500 ? maybeErr.status : 500;
    if (status >= 500) {
      console.error('[API error]', maybeErr?.message || 'Internal error');
      res.status(500).json({ error: 'Internal server error.' });
      return;
    }
    res.status(status).json({ error: maybeErr?.message || 'API request failed.' });
  });

  const setVadAssetHeaders = (res: Response, filePath: string) => {
    if (filePath.endsWith('.wasm')) {
      res.setHeader('Content-Type', 'application/wasm');
    } else if (filePath.endsWith('.mjs') || filePath.endsWith('.js')) {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    } else if (filePath.endsWith('.onnx')) {
      res.setHeader('Content-Type', 'application/octet-stream');
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
  };
  const vadDirs = [
    path.resolve(__dirname, 'dist/vad'),
    path.resolve(__dirname, 'node_modules/@ricky0123/vad-web/dist'),
    path.resolve(__dirname, 'node_modules/onnxruntime-web/dist'),
  ];
  for (const dir of vadDirs) {
    if (fs.existsSync(dir)) {
      app.use('/vad', express.static(dir, { setHeaders: setVadAssetHeaders }));
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    // Prevent Vite's dev client from opening a WebSocket to port 24678 behind Cloud Run proxy
    // while keeping CSS injection and React Refresh helpers intact.
    app.get('/@vite/client', (_req, res) => {
      res.type('application/javascript').send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style && style.parentNode) {
    style.parentNode.removeChild(style);
  }
  sheetsMap.delete(id);
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (typeof url !== 'string' || (url[0] !== '.' && url[0] !== '/')) return url;
  const pathname = url.replace(/[?#].*$/, '');
  const u = new URL(url, 'http://vite.dev');
  return pathname + '?' + queryToInject + (u.search ? '&' + u.search.slice(1) : '') + (u.hash || '');
}
export class ErrorOverlay {}
`);
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir, { dotfiles: 'ignore', etag: false, index: false }));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.use(globalErrorHandler);

  const port = Number(process.env.PORT) || 3000;
  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 2 * 1024 * 1024,
  });

  server.on('upgrade', (request, socket, head) => {
    try {
      const reqUrl = new URL(request.url || '/', 'http://localhost');
      const wsGuard = verifyWebSocketUpgradeSecurity(request, reqUrl.pathname);
      if (!wsGuard.ok) {
        socket.write(
          `HTTP/1.1 ${wsGuard.status} ${wsGuard.reason}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${wsGuard.reason}`,
        );
        socket.destroy();
        return;
      }
      if (
        reqUrl.pathname === '/api/twilio/media-stream' ||
        reqUrl.pathname === '/api/telnyx/media-stream' ||
        reqUrl.pathname === '/api/calls/live-ws'
      ) {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
        return;
      }
      socket.destroy();
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', async (ws, request) => {
    const reqUrl = new URL(request.url || '/', 'http://localhost');

    // 1a. Telnyx Media Streams Bidirectional WebSocket
    if (reqUrl.pathname === '/api/telnyx/media-stream') {
      const sig = reqUrl.searchParams.get('sig') || '';
      const streamToken = reqUrl.searchParams.get('token') || '';
      const tokenClaims = streamToken ? verifyMediaStreamToken(streamToken, 'telnyx') : null;
      if (!verifyTelnyxStreamSecret(sig) && !tokenClaims) {
        ws.close(1008, 'Unauthorized');
        return;
      }
      let currentCallControlId = '';
      let currentStreamId = '';
      let pendingCallerChunks: Buffer[] = [];
      let silentCallerStreak = 0;
      let callerFlushTimer: ReturnType<typeof setTimeout> | null = null;
      const flushCallerAudio = () => {
        if (callerFlushTimer) {
          clearTimeout(callerFlushTimer);
          callerFlushTimer = null;
        }
        if (pendingCallerChunks.length === 0 || !currentCallControlId) {
          pendingCallerChunks = [];
          return;
        }
        const merged =
          pendingCallerChunks.length === 1
            ? pendingCallerChunks[0]
            : Buffer.concat(pendingCallerChunks);
        pendingCallerChunks = [];
        const guardedMerged = applyCallerReturnGuard(currentCallControlId, merged);
        if (!guardedMerged) {
          return;
        }
        const browserSession = browserLiveSessions.get(currentCallControlId);
        if (
          browserSession &&
          !browserSession.closed &&
          browserSession.ws.readyState === browserSession.ws.OPEN
        ) {
          browserSession.ws.send(
            JSON.stringify({
              type: 'caller_audio',
              mulawBase64: guardedMerged.toString('base64'),
            }),
          );
        }
      };

      const telnyxPingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, 15_000);

      ws.on('message', async (rawData) => {
        try {
          const msg = JSON.parse(rawData.toString()) as {
            event?: string;
            call_control_id?: string;
            stream_id?: string;
            start?: {
              call_control_id?: string;
              stream_id?: string;
            };
            media?: { payload?: string; track?: string };
            stop?: { call_control_id?: string };
          };

          if (msg.event === 'start' && msg.start) {
            currentCallControlId =
              msg.start.call_control_id || msg.call_control_id || currentCallControlId;
            currentStreamId = msg.start.stream_id || msg.stream_id || currentCallControlId;
            if (tokenClaims && currentCallControlId && tokenClaims.callSid !== currentCallControlId) {
              ws.close(1008, 'Unauthorized stream call mismatch');
              return;
            }
            if (currentCallControlId) {
              const rec = liveCallStore.get(currentCallControlId);
              if (rec && (rec.declined || rec.status === 'completed' || rec.status === 'failed')) {
                ws.close(1000, 'Call already ended');
                return;
              }
              const prevStream = twilioLiveStreams.get(currentCallControlId);
              if (prevStream && prevStream.ws !== ws) {
                prevStream.pacer.stop();
                try {
                  prevStream.ws.close();
                } catch {
                  // ignore
                }
              }
              const pacer = new TwilioStreamPacer(ws, currentStreamId, 'telnyx');
              twilioLiveStreams.set(currentCallControlId, {
                callSid: currentCallControlId,
                streamSid: currentStreamId,
                ws,
                pacer,
                bidirectional: true,
              });
              let shouldBroadcastActive = !rec;
              if (rec) {
                if (canAdvanceCallStatus(rec.status, 'active')) {
                  rec.status = 'active';
                  shouldBroadcastActive = true;
                }
                rec.twimlStarted = true;
                rec.pendingOpeningAudioUrl = undefined;
                rec.updatedAt = Date.now();
              }
              if (shouldBroadcastActive) {
                broadcastCallStatus(
                  {
                    providerCallId: currentCallControlId,
                    status: 'active',
                    rawStatus: 'media-stream-started',
                    provider: 'telnyx',
                  },
                  rec?.workspaceId,
                  rec?.ownerUserId,
                );
              }
              notifyTwilioLinked(currentCallControlId);
              notifyEngineNotice(currentCallControlId, '');

              const queuedRefs: PendingClipRef[] = [];
              if (rec?.pendingOpeningClipId) {
                queuedRefs.push({
                  clipId: rec.pendingOpeningClipId,
                  metaToken: rec.pendingOpeningMetaToken,
                });
                rec.pendingOpeningClipId = undefined;
                rec.pendingOpeningMetaToken = undefined;
              }
              if (rec?.pendingClipIds?.length) {
                while (rec.pendingClipIds.length > 0) {
                  const next = shiftPendingClip(rec);
                  if (next && !queuedRefs.some((q) => q.clipId === next.clipId)) {
                    queuedRefs.push(next);
                  }
                }
              }
                let openingMulawBytes = 0;
                for (const item of queuedRefs) {
                  let clip = clipStore.get(item.clipId);
                  if (!clip && item.metaToken) {
                    const meta = verifySignedClipMeta(item.metaToken);
                    if (meta) {
                      try {
                        const regenerated = await synthesizeVoiceClip({
                          text: meta.text,
                          voiceProvider: meta.voiceProvider,
                          voiceId: meta.voiceId,
                          stylePrompt: meta.stylePrompt,
                          baseVoiceName: meta.baseVoiceName,
                        });
                        clip = {
                          buffer: regenerated.buffer,
                          mimeType: regenerated.mimeType,
                          mulawBuffer: regenerated.mulawBuffer,
                          createdAt: Date.now(),
                        };
                        clipStore.set(item.clipId, clip);
                      } catch {
                        // skip failed hydration
                      }
                    }
                  }
                  if (clip && ws.readyState === ws.OPEN) {
                    const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
                    openingMulawBytes += mulaw.length;
                    pacer.enqueue(mulaw);
                    pacer.flushTail();
                    markOutboundEchoGuard(currentCallControlId, 220);
                  }
                }
                const agentBridge = activeCallAgentBridges.get(currentCallControlId);
                if (agentBridge) {
                  const openingMs = openingMulawBytes > 0 ? Math.round(openingMulawBytes / 8) : 0;
                  agentBridge.onStreamStarted(openingMs);
                  if (openingMulawBytes === 0 && agentBridge.config.greeting) {
                    agentBridge.speakGreeting();
                  }
                }
              }
          } else if (
            msg.event === 'media' &&
            msg.media?.payload &&
            currentCallControlId
          ) {
            const track = (msg.media.track || (msg as { track?: string }).track || '').toLowerCase();
            if (track && track !== 'inbound' && track !== 'inbound_track') {
              return;
            }
            const rawMulaw = Buffer.from(msg.media.payload, 'base64');
            if (rawMulaw.length > 0) {
              // Always feed continuous inbound frames (including silence) so Deepgram & AssemblyAI detect end-of-turn
              activeCallAgentBridges.get(currentCallControlId)?.feedCallerMulaw(rawMulaw);
            }
            if (CALLER_RETURN_GUARD_MODE === 'legacy' && shouldSuppressCallerReturn(currentCallControlId, rawMulaw)) {
              pendingCallerChunks = [];
              if (callerFlushTimer) {
                clearTimeout(callerFlushTimer);
                callerFlushTimer = null;
              }
              return;
            }
            if (rawMulaw.length > 0) {
              if (isMulawBufferSilent(rawMulaw)) {
                silentCallerStreak += 1;
                if (silentCallerStreak <= 3 && pendingCallerChunks.length > 0) {
                  // Bridge up to 60ms of soft syllable dips cleanly so caller speech never breaks
                  pendingCallerChunks.push(rawMulaw);
                  if (silentCallerStreak >= 3) {
                    flushCallerAudio();
                  } else if (!callerFlushTimer) {
                    callerFlushTimer = setTimeout(flushCallerAudio, 24);
                  }
                } else if (pendingCallerChunks.length > 0) {
                  flushCallerAudio();
                }
              } else {
                silentCallerStreak = 0;
                pendingCallerChunks.push(rawMulaw);
                if (pendingCallerChunks.length >= 2) {
                  flushCallerAudio();
                } else if (!callerFlushTimer) {
                  callerFlushTimer = setTimeout(flushCallerAudio, 24);
                }
              }
            }
          } else if (msg.event === 'stop') {
            flushCallerAudio();
            const active = currentCallControlId
              ? twilioLiveStreams.get(currentCallControlId)
              : undefined;
            if (active && active.ws === ws) {
              active.pacer.stop();
              twilioLiveStreams.delete(currentCallControlId);
              closeLiveCallAgentBridge(currentCallControlId);
            }
          }
        } catch {
          // ignore malformed Telnyx stream frames
        }
      });

      ws.on('close', () => {
        clearInterval(telnyxPingTimer);
        if (callerFlushTimer) {
          clearTimeout(callerFlushTimer);
          callerFlushTimer = null;
        }
        pendingCallerChunks = [];
        const active = currentCallControlId
          ? twilioLiveStreams.get(currentCallControlId)
          : undefined;
        if (active && active.ws === ws) {
          active.pacer.stop();
          twilioLiveStreams.delete(currentCallControlId);
          closeLiveCallAgentBridge(currentCallControlId);
        }
      });
      return;
    }

    // 1b. Twilio / SignalWire Media Streams Bidirectional WebSocket
    if (reqUrl.pathname === '/api/twilio/media-stream') {
      const queryToken = reqUrl.searchParams.get('token') || '';
      const queryTokenClaims = queryToken ? verifyMediaStreamToken(queryToken, 'twilio') : null;
      if (queryToken && !queryTokenClaims) {
        ws.close(1008, 'Unauthorized stream token');
        return;
      }
      let streamAuthorized = Boolean(queryTokenClaims);
      let currentCallSid = '';
      let currentStreamSid = '';
      let pendingCallerChunks: Buffer[] = [];
      let silentCallerStreak = 0;
      let callerFlushTimer: ReturnType<typeof setTimeout> | null = null;
      const flushCallerAudio = () => {
        if (callerFlushTimer) {
          clearTimeout(callerFlushTimer);
          callerFlushTimer = null;
        }
        if (pendingCallerChunks.length === 0 || !currentCallSid) {
          pendingCallerChunks = [];
          return;
        }
        const merged =
          pendingCallerChunks.length === 1
            ? pendingCallerChunks[0]
            : Buffer.concat(pendingCallerChunks);
        pendingCallerChunks = [];
        const guardedMerged = applyCallerReturnGuard(currentCallSid, merged);
        if (!guardedMerged) {
          return;
        }
        const browserSession = browserLiveSessions.get(currentCallSid);
        if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
          browserSession.ws.send(
            JSON.stringify({
              type: 'caller_audio',
              mulawBase64: guardedMerged.toString('base64'),
            }),
          );
        }
      };

      const twilioPingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, 15_000);

      ws.on('message', async (rawData) => {
        try {
          const msg = JSON.parse(rawData.toString()) as {
            event?: string;
            streamSid?: string;
            callSid?: string;
            start?: {
              streamSid?: string;
              callSid?: string;
              customParameters?: Record<string, string>;
            };
            media?: { payload?: string; track?: string };
          };

          if (msg.event === 'start' && msg.start) {
            currentStreamSid = msg.start.streamSid || msg.streamSid || '';
            currentCallSid =
              msg.start.customParameters?.callSid ||
              msg.start.callSid ||
              msg.callSid ||
              '';
            const paramToken = msg.start.customParameters?.streamToken || '';
            const tokenClaims =
              queryTokenClaims || (paramToken ? verifyMediaStreamToken(paramToken, 'twilio') : null);
            if (!tokenClaims) {
              ws.close(1008, 'Unauthorized media stream');
              return;
            }
            if (currentCallSid && tokenClaims.callSid && tokenClaims.callSid !== currentCallSid) {
              ws.close(1008, 'Media stream call mismatch');
              return;
            }
            streamAuthorized = true;

            const openingClipId = msg.start.customParameters?.openingClipId || '';
            const openingMetaToken = msg.start.customParameters?.openingMetaToken || '';
            const bidirectional =
              msg.start.customParameters?.streamMode !== 'unidirectional' &&
              Boolean(currentStreamSid);
            const paramCarrier = msg.start.customParameters?.carrier;

            if (currentCallSid) {
              const rec = liveCallStore.get(currentCallSid);
              if (rec && (rec.declined || rec.status === 'completed' || rec.status === 'failed')) {
                ws.close(1000, 'Call already ended');
                return;
              }
              const prevTwilioStream = twilioLiveStreams.get(currentCallSid);
              if (prevTwilioStream && prevTwilioStream.ws !== ws) {
                prevTwilioStream.pacer.stop();
                try {
                  prevTwilioStream.ws.close();
                } catch {
                  // ignore
                }
              }
              const pacer = new TwilioStreamPacer(ws, currentStreamSid);
              twilioLiveStreams.set(currentCallSid, {
                callSid: currentCallSid,
                streamSid: currentStreamSid,
                ws,
                pacer,
                openingClipId,
                bidirectional,
              });
              if (rec) {
                if (rec.direction === 'outbound' || rec.answeredAt || rec.status === 'active') {
                  const wasUnanswered = !rec.answeredAt;
                  markCallAnswered(rec);
                  if (wasUnanswered) {
                    void persistCallStatusToDb(currentCallSid, 'active');
                    startCallBillingMeter(currentCallSid);
                  }
                }
                rec.twimlStarted = true;
                rec.updatedAt = Date.now();
              }
              const streamCarrier: 'twilio' | 'signalwire' =
                paramCarrier === 'signalwire' || rec?.provider === 'signalwire'
                  ? 'signalwire'
                  : 'twilio';
              if (!rec || rec.answeredAt) {
                broadcastCallStatus(
                  {
                    providerCallId: currentCallSid,
                    status: 'active',
                    rawStatus: 'media-stream-started',
                    answeredAt: rec?.answeredAt,
                    provider: streamCarrier,
                  },
                  rec?.workspaceId,
                  rec?.ownerUserId,
                );
              }

              const browserSession = browserLiveSessions.get(currentCallSid);
              if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
                browserSession.ws.send(
                  JSON.stringify({ type: 'twilio_stream_status', connected: true }),
                );
              }
              notifyEngineNotice(currentCallSid, '');

              if (bidirectional) {
                const queuedRefs: PendingClipRef[] = [];
                if (openingClipId) {
                  queuedRefs.push({ clipId: openingClipId, metaToken: openingMetaToken || undefined });
                }
                if (rec?.pendingClipIds?.length) {
                  while (rec.pendingClipIds.length > 0) {
                    const next = shiftPendingClip(rec);
                    if (next && !queuedRefs.some((q) => q.clipId === next.clipId)) {
                      queuedRefs.push(next);
                    }
                  }
                }
                let openingMulawBytes = 0;
                for (const item of queuedRefs) {
                  let clip = clipStore.get(item.clipId);
                  if (!clip && item.metaToken) {
                    const meta = verifySignedClipMeta(item.metaToken);
                    if (meta) {
                      try {
                        const regenerated = await synthesizeVoiceClip({
                          text: meta.text,
                          voiceProvider: meta.voiceProvider,
                          voiceId: meta.voiceId,
                          stylePrompt: meta.stylePrompt,
                          baseVoiceName: meta.baseVoiceName,
                        });
                        clip = {
                          buffer: regenerated.buffer,
                          mimeType: regenerated.mimeType,
                          mulawBuffer: regenerated.mulawBuffer,
                          createdAt: Date.now(),
                        };
                        clipStore.set(item.clipId, clip);
                      } catch {
                        // skip failed hydration
                      }
                    }
                  }
                  if (clip && ws.readyState === ws.OPEN) {
                    const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
                    openingMulawBytes += mulaw.length;
                    pacer.enqueue(mulaw);
                    pacer.flushTail();
                    markOutboundEchoGuard(currentCallSid, 220);
                  }
                }
                const agentBridge = activeCallAgentBridges.get(currentCallSid);
                if (agentBridge) {
                  const openingMs = openingMulawBytes > 0 ? Math.round(openingMulawBytes / 8) : 0;
                  agentBridge.onStreamStarted(openingMs);
                  if (openingMulawBytes === 0 && agentBridge.config.greeting) {
                    agentBridge.speakGreeting();
                  }
                }
              }
            }
          } else if (msg.event === 'media' && msg.media?.payload && currentCallSid) {
            if (!streamAuthorized) {
              ws.close(1008, 'Unauthorized media stream');
              return;
            }
            const track = (msg.media.track || (msg as { track?: string }).track || '').toLowerCase();
            if (track && track !== 'inbound' && track !== 'inbound_track') {
              return;
            }
            const rawMulaw = Buffer.from(msg.media.payload, 'base64');
            if (rawMulaw.length > 0) {
              // Always feed continuous inbound frames (including silence) so Deepgram & AssemblyAI detect end-of-turn
              activeCallAgentBridges.get(currentCallSid)?.feedCallerMulaw(rawMulaw);
            }
            if (CALLER_RETURN_GUARD_MODE === 'legacy' && shouldSuppressCallerReturn(currentCallSid, rawMulaw)) {
              pendingCallerChunks = [];
              if (callerFlushTimer) {
                clearTimeout(callerFlushTimer);
                callerFlushTimer = null;
              }
              return;
            }
            if (rawMulaw.length > 0) {
              if (isMulawBufferSilent(rawMulaw)) {
                silentCallerStreak += 1;
                if (silentCallerStreak <= 3 && pendingCallerChunks.length > 0) {
                  // Bridge up to 60ms of soft syllable dips cleanly so caller speech never breaks
                  pendingCallerChunks.push(rawMulaw);
                  if (silentCallerStreak >= 3) {
                    flushCallerAudio();
                  } else if (!callerFlushTimer) {
                    callerFlushTimer = setTimeout(flushCallerAudio, 24);
                  }
                } else if (pendingCallerChunks.length > 0) {
                  flushCallerAudio();
                }
              } else {
                silentCallerStreak = 0;
                pendingCallerChunks.push(rawMulaw);
                if (pendingCallerChunks.length >= 2) {
                  flushCallerAudio();
                } else if (!callerFlushTimer) {
                  callerFlushTimer = setTimeout(flushCallerAudio, 24);
                }
              }
            }
          } else if (msg.event === 'stop') {
            flushCallerAudio();
            const active = currentCallSid ? twilioLiveStreams.get(currentCallSid) : undefined;
            if (active && active.ws === ws) {
              active.pacer.stop();
              twilioLiveStreams.delete(currentCallSid);
              closeLiveCallAgentBridge(currentCallSid);
            }
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.on('close', () => {
        clearInterval(twilioPingTimer);
        if (callerFlushTimer) {
          clearTimeout(callerFlushTimer);
          callerFlushTimer = null;
        }
        pendingCallerChunks = [];
        const active = currentCallSid ? twilioLiveStreams.get(currentCallSid) : undefined;
        if (active && active.ws === ws) {
          active.pacer.stop();
          twilioLiveStreams.delete(currentCallSid);
          closeLiveCallAgentBridge(currentCallSid);
        }
      });
      return;
    }

    // 2. Browser Live Voice WebSocket (Streaming STT->TTS, Direct S2S, Seed-VC fail-closed)
    if (reqUrl.pathname === '/api/calls/live-ws') {
      const authHeader = request.headers.authorization;
      const bearerToken =
        authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const token = (reqUrl.searchParams.get('token') || bearerToken || '').trim();
      const user = await verifySupabaseToken(token);
      if (!user) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: 'Valid Supabase session required.' }));
          ws.close(1008, 'Unauthorized');
        }
        return;
      }

      const { member, workspace } = await runWithSupabaseAccessToken(token, () =>
        loadUserWorkspaceContext(user.uid),
      );
      if (!member || !workspace || !member.active || !workspace.approved || workspace.approval_status !== 'approved') {
        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'error',
              message:
                'Active workspace membership and approved workspace status are required before live calling. Please contact support@relaytones.com to get your workspace approved.',
            }),
          );
          ws.close(1008, 'Workspace not approved');
        }
        return;
      }

      const wsSubdomainCheck = checkWorkspaceSubdomainAccess(request, workspace);
      if (!wsSubdomainCheck.allowed) {
        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'error',
              message: wsSubdomainCheck.message || 'This account cannot be used on this subdomain.',
            }),
          );
          ws.close(1008, 'Wrong portal subdomain');
        }
        return;
      }

      const rawCallSid = reqUrl.searchParams.get('callSid') || 'local';
      const callSid = rawCallSid === 'local' ? `local:${user.uid}` : rawCallSid;
      const memRec = liveCallStore.get(callSid);
      if (rawCallSid.startsWith('sim_')) {
        if (!memRec || memRec.workspaceId !== workspace.id || memRec.ownerUserId !== user.uid) {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'error', message: 'Forbidden: you do not own this call.' }));
            ws.close(1008, 'Forbidden');
          }
          return;
        }
      } else if (rawCallSid !== 'local') {
        const ownsCall = await runWithSupabaseAccessToken(token, () =>
          verifyUserOwnsCall({
            userId: user.uid,
            workspaceId: workspace.id,
            providerCallId: callSid,
            inMemoryOwnerId: memRec?.ownerUserId,
          }),
        );
        if (!ownsCall) {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'error', message: 'Forbidden: you do not own this call.' }));
            ws.close(1008, 'Forbidden');
          }
          return;
        }
      }

      const baseUrl = getBaseUrl(request);
      const reqEngine = reqUrl.searchParams.get('engine');
      const initialEngine: BrowserLiveSession['engine'] =
        reqEngine === 'direct-passthrough'
          ? 'direct-passthrough'
          : reqEngine === 'agent-autonomous'
            ? 'agent-autonomous'
            : reqEngine === 'rvc-stream'
              ? 'rvc-stream'
              : reqEngine === 'speech-to-speech'
                ? 'speech-to-speech'
                : 'streaming-stt-tts';
      const status = getProviderStatus();

      const sessionObj: BrowserLiveSession = {
        callSid,
        baseUrl,
        ws,
        engine: initialEngine,
        voiceProvider: reqUrl.searchParams.get('voiceProvider') || status.activeVoiceProvider,
        voiceId: reqUrl.searchParams.get('voiceId') || '',
        stylePrompt: '',
        baseVoiceName: reqUrl.searchParams.get('baseVoiceName') || 'Charon',
        mode: reqUrl.searchParams.get('mode') === 'pstn' ? 'pstn' : 'local-preview',
        monitorSelf: reqUrl.searchParams.get('mode') !== 'pstn',
        echoGuardEnabled: reqUrl.searchParams.get('mode') === 'pstn',
        userMicSpeaking: false,
        lastMicAudioAt: 0,
        outboundEchoGuardUntil: 0,
        ttsInFlightCount: 0,
        s2sNoiseIsolation: true,
        s2sGeneration: 0,
        s2sPlaybackEndAt: 0,
        s2sRecentHashes: [],
        s2sSeenUtteranceIds: new Set<string>(),
        geminiSession: null,
        connectingGeneration: null,
        sttGeneration: 0,
        pendingPcmQueue: [],
        pendingRawPcmChunks: [],
        pendingRawPcmBytes: 0,
        pendingTextBuffer: '',
        latestInterimText: '',
        turnSpokenNorm: '',
        turnSpokenLocked: false,
        turnAudioSent: false,
        seenTurnCompleteSinceAudio: false,
        pendingTurnReset: false,
        turnEndedAt: 0,
        fallbackTranscribing: false,
        geminiSttFailed: false,
        geminiSttConsecutiveFailures: 0,
        dgWs: null,
        dgConnecting: false,
        dgReady: false,
        dgDisabled: false,
        dgTier: 'nova-3',
        dgModelIndex: 0,
        dgFluxTurnActive: false,
        dgFluxTurnIndex: null,
        dgSpokenTurnIndices: new Set<number>(),
        dgEagerWarmSent: false,
        dgReconnectAttempts: 0,
        dgReconnectTimer: null,
        dgFatalError: false,
        dgTurnConsumedNorm: '',
        dgTurnLastTranscript: '',
        dgPendingPcmQueue: [],
        dgFinalBuffer: '',
        dgFinalizePending: false,
        dgAudioSinceFlush: false,
        dgLastAudioSentAt: 0,
        dgWaitSpokenWords: [],
        dgWaitSpokenAt: 0,
        lastDeepgramSpokenNorm: '',
        lastDeepgramSpokenAt: 0,
        recentSpokenUtterances: [],
        dgKeepAliveTimer: null,
        dgFlushTimer: null,
        dgFinalWaitTimer: null,
        dgKeyterms: [],
        dgLanguage:
          (reqUrl.searchParams.get('sttLanguage') || process.env.DEEPGRAM_LANGUAGE || 'multi')
            .trim()
            .slice(0, 16) || 'multi',
        dgPttMode: reqUrl.searchParams.get('micControlMode') === 'ptt',
        sttProvider: (() => {
          const requested = (
            reqUrl.searchParams.get('sttProvider') ||
            process.env.STT_PROVIDER ||
            ''
          )
            .trim()
            .toLowerCase();
          if (requested === 'deepgram') return 'deepgram';
          if (requested === 'assemblyai') return 'assemblyai';
          return getAssemblyAiApiKey() ? 'assemblyai' : 'deepgram';
        })(),
        aaiWs: null,
        aaiConnecting: false,
        aaiReady: false,
        aaiDisabled: false,
        aaiFatalError: false,
        aaiModelIndex: 0,
        aaiActiveModel: 'assemblyai-stt-3-7-realtime-agent',
        aaiReconnectAttempts: 0,
        aaiReconnectTimer: null,
        aaiKeepAliveTimer: null,
        aaiSpokenTurnOrders: new Set<number>(),
        aaiTurnActive: false,
        cartesiaBridge:
          initialEngine !== 'agent-autonomous' &&
          initialEngine !== 'direct-passthrough' &&
          process.env.CARTESIA_API_KEY
            ? createCartesiaLiveBridge()
            : null,
        elevenLabsBridge:
          initialEngine !== 'agent-autonomous' &&
          initialEngine !== 'direct-passthrough' &&
          process.env.ELEVENLABS_API_KEY
            ? createElevenLabsLiveBridge()
            : null,
        deepgramAuraBridge:
          initialEngine !== 'agent-autonomous' &&
          initialEngine !== 'direct-passthrough' &&
          getDeepgramApiKey()
            ? createDeepgramAuraLiveBridge()
            : null,
        rvcWs: null,
        rvcConnecting: false,
        rvcReady: false,
        rvcWorkerReady: false,
        rvcConversionFailed: false,
        rvcWatchdogTimer: null,
        rvcInitWatchdogTimer: null,
        rvcReconnectAttempts: 0,
        rvcReconnectTimer: null,
        rvcPitchShift: Number.parseInt(process.env.SEED_VC_PITCH_SHIFT || '0', 10) || 0,
        rvcF0Condition: (process.env.SEED_VC_F0_CONDITION || 'false').toLowerCase() === 'true',
        rvcPendingChunks: [],
        rvcActiveBurst: false,
        rvcBurstTimer: null,
        rvcReferenceAudioUrl: undefined,
        workspaceId: workspace.id,
        ownerUserId: user.uid,
        agentConfig: null,
        agentHistory: [],
        localAgentBridge: null,
        ttsChain: Promise.resolve(),
        synthesisEpoch: 0,
        activeTtsAbort: null,
        flushTimer: null,
        finalWaitTimer: null,
        turnResetTimer: null,
        sentNotice: false,
        closed: false,
      };
      if (sessionObj.voiceProvider === 'cartesia' && sessionObj.cartesiaBridge) {
        sessionObj.cartesiaBridge.warmUp();
      } else if (
        sessionObj.voiceProvider === 'elevenlabs' &&
        sessionObj.voiceId &&
        sessionObj.elevenLabsBridge
      ) {
        sessionObj.elevenLabsBridge.warmUp(sessionObj.voiceId);
      } else if (
        sessionObj.deepgramAuraBridge &&
        (sessionObj.voiceProvider === 'deepgram-aura' ||
          Date.now() < geminiTtsCooldownUntil ||
          !process.env.GEMINI_API_KEY)
      ) {
        sessionObj.deepgramAuraBridge.warmUp(
          resolveDeepgramAuraModel(sessionObj.voiceId, sessionObj.baseVoiceName).primary,
        );
      }
      const browserPingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, 15_000);

      const prevSession = browserLiveSessions.get(callSid);
      if (prevSession && prevSession.ws !== ws) {
        prevSession.closed = true;
        prevSession.synthesisEpoch += 1;
        prevSession.activeTtsAbort?.abort();
        prevSession.activeTtsAbort = null;
        prevSession.cartesiaBridge?.close();
        prevSession.elevenLabsBridge?.close();
        prevSession.deepgramAuraBridge?.close();
        if (prevSession.flushTimer) clearTimeout(prevSession.flushTimer);
        if (prevSession.finalWaitTimer) clearTimeout(prevSession.finalWaitTimer);
        if (prevSession.turnResetTimer) clearTimeout(prevSession.turnResetTimer);
        if (prevSession.dgKeepAliveTimer) clearInterval(prevSession.dgKeepAliveTimer);
        if (prevSession.dgFlushTimer) clearTimeout(prevSession.dgFlushTimer);
        if (prevSession.dgFinalWaitTimer) clearTimeout(prevSession.dgFinalWaitTimer);
        if (prevSession.rvcBurstTimer) clearTimeout(prevSession.rvcBurstTimer);
        if (prevSession.rvcWatchdogTimer) clearTimeout(prevSession.rvcWatchdogTimer);
        try {
          prevSession.geminiSession?.close();
        } catch {
          // ignore
        }
        try {
          prevSession.dgWs?.close();
        } catch {
          // ignore
        }
        try {
          prevSession.rvcWs?.close();
        } catch {
          // ignore
        }
        try {
          prevSession.ws.close();
        } catch {
          // ignore
        }
      }
      browserLiveSessions.set(callSid, sessionObj);

      const safeSend = (payload: Record<string, unknown>) => {
        if (!sessionObj.closed && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(payload));
        }
      };

      // Deepgram recommends 80ms linear16 chunks (2560 bytes @ 16kHz mono PCM16) for Flux stability & accuracy
      const DG_FLUX_CHUNK_BYTES = 2560;
      let dgOutBuf: Buffer = Buffer.alloc(0);

      const clearRawPcmBuffer = () => {
        sessionObj.pendingRawPcmChunks = [];
        sessionObj.pendingRawPcmBytes = 0;
      };

      const flushTranscriptToVoice = async (
        forcedText?: string,
        opts?: { continueTurn?: boolean; manualTyped?: boolean },
      ) => {
        if (sessionObj.flushTimer) {
          clearTimeout(sessionObj.flushTimer);
          sessionObj.flushTimer = null;
        }
        if (sessionObj.finalWaitTimer) {
          clearTimeout(sessionObj.finalWaitTimer);
          sessionObj.finalWaitTimer = null;
        }
        if (!forcedText && sessionObj.turnSpokenLocked) {
          sessionObj.pendingTextBuffer = '';
          sessionObj.latestInterimText = '';
          clearRawPcmBuffer();
          safeSend({ type: 'interim_transcript', text: '' });
          return;
        }
        const rawCandidate = (forcedText ?? (sessionObj.pendingTextBuffer || sessionObj.latestInterimText)).trim();
        if (!forcedText) {
          sessionObj.pendingTextBuffer = '';
          sessionObj.latestInterimText = '';
        }
        let phrase = forcedText ? rawCandidate : sanitizeTranscriptPhrase(rawCandidate);

        // Only run batch PCM fallback when Gemini Live STT is NOT connected or connecting,
        // preventing Live STT and fallback from racing and speaking the same phrase twice.
        if (
          !phrase &&
          !forcedText &&
          !sessionObj.geminiSession &&
          sessionObj.connectingGeneration === null &&
          !sessionObj.fallbackTranscribing &&
          sessionObj.pendingRawPcmBytes >= 8_000 &&
          process.env.GEMINI_API_KEY
        ) {
          const rawPcm = Buffer.concat(sessionObj.pendingRawPcmChunks);
          clearRawPcmBuffer();
          if (computePcm16Rms(rawPcm) >= 0.005) {
            sessionObj.fallbackTranscribing = true;
            const wavBuf = pcm16BufferToWav(rawPcm, 16000, 1);
            try {
              phrase = sanitizeTranscriptPhrase(
                (await transcribeAudioWithFallback('audio/wav', wavBuf.toString('base64'))).trim(),
              );
            } catch {
              // ignore fallback failure
            } finally {
              sessionObj.fallbackTranscribing = false;
            }
          }
        } else {
          clearRawPcmBuffer();
        }

        if (!phrase) {
          if (!opts?.continueTurn) {
            sessionObj.cartesiaBridge?.finishActiveContext();
            safeSend({ type: 'interim_transcript', text: '' });
          }
          return;
        }

        if (!forcedText) {
          if (sessionObj.turnSpokenNorm) {
            const stripped = stripLeadingSpokenPrefix(phrase, sessionObj.turnSpokenNorm);
            if (!stripped) {
              if (sessionObj.pendingTurnReset && !sessionObj.turnAudioSent) {
                sessionObj.turnSpokenLocked = true;
              }
              safeSend({ type: 'interim_transcript', text: '' });
              return;
            }
            phrase = sanitizeTranscriptPhrase(stripped);
            if (!phrase) {
              if (sessionObj.pendingTurnReset && !sessionObj.turnAudioSent) {
                sessionObj.turnSpokenLocked = true;
              }
              safeSend({ type: 'interim_transcript', text: '' });
              return;
            }
          }
          const norm = normalizeTranscriptWords(phrase);
          if (!norm) {
            safeSend({ type: 'interim_transcript', text: '' });
            return;
          }
          sessionObj.turnSpokenNorm = normalizeTranscriptWords(
            sessionObj.turnSpokenNorm ? `${sessionObj.turnSpokenNorm} ${norm}` : norm,
          );
          if (sessionObj.pendingTurnReset && !sessionObj.turnAudioSent) {
            sessionObj.turnSpokenLocked = true;
          }
        }

        const spokenNorm = normalizeTranscriptWords(phrase);
        let recentEntry: BrowserLiveSession['recentSpokenUtterances'][number] | null = null;
        if (!opts?.manualTyped && spokenNorm) {
          const nowMs = Date.now();
          if (
            isLikelyEchoOrDuplicateSpeech(
              spokenNorm,
              sessionObj.recentSpokenUtterances,
              nowMs,
              sessionObj.ttsInFlightCount > 0,
            )
          ) {
            if (!opts?.continueTurn) {
              sessionObj.cartesiaBridge?.finishActiveContext();
              safeSend({ type: 'interim_transcript', text: '' });
            }
            return;
          }
          const estPlaybackMs = Math.max(1100, Math.min(18000, spokenNorm.length * 75 + 650));
          recentEntry = {
            norm: spokenNorm,
            words: spokenNorm.split(' ').filter(Boolean),
            spokenAt: nowMs,
            playbackEndAt: nowMs + estPlaybackMs,
          };
          sessionObj.recentSpokenUtterances.push(recentEntry);
          if (sessionObj.recentSpokenUtterances.length > 10) {
            sessionObj.recentSpokenUtterances.shift();
          }
        }

        const isLocalAgentTurn =
          sessionObj.mode === 'local-preview' &&
          Boolean(sessionObj.agentConfig) &&
          !opts?.manualTyped;
        const activeAgent = isLocalAgentTurn ? sessionObj.agentConfig : null;
        if (isLocalAgentTurn && activeAgent) {
          sessionObj.agentHistory.push({ from: 'caller', text: phrase });
          if (sessionObj.agentHistory.length > 16) {
            sessionObj.agentHistory.splice(0, sessionObj.agentHistory.length - 16);
          }
          safeSend({
            type: 'agent_transcript',
            speaker: 'caller',
            text: phrase,
            sttProvider: sessionObj.sttProvider,
          });
        }

        safeSend({ type: 'synthesizing', text: phrase });
        sessionObj.ttsInFlightCount += 1;
        const myEpoch = sessionObj.synthesisEpoch;
        const continueTurn = Boolean(opts?.continueTurn);
        const runSynthesis = async () => {
          if (sessionObj.closed || myEpoch !== sessionObj.synthesisEpoch) return;
          const abortCtrl = new AbortController();
          sessionObj.activeTtsAbort = abortCtrl;
          const synthStartedAt = Date.now();
          try {
            let textToSpeak = phrase;
            let effectiveVoiceProvider = sessionObj.voiceProvider;
            let effectiveVoiceId = sessionObj.voiceId;
            let effectiveBaseVoice = sessionObj.baseVoiceName;

            if (isLocalAgentTurn && activeAgent) {
              const replyText = await generateVoiceAgentReply({
                agent: activeAgent,
                callerText: phrase,
                history: sessionObj.agentHistory,
              });
              if (sessionObj.closed || abortCtrl.signal.aborted || myEpoch !== sessionObj.synthesisEpoch) {
                safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
                return;
              }
              textToSpeak = replyText || phrase;
              sessionObj.agentHistory.push({ from: 'agent', text: textToSpeak });
              if (sessionObj.agentHistory.length > 16) {
                sessionObj.agentHistory.splice(0, sessionObj.agentHistory.length - 16);
              }
              const replyNorm = normalizeTranscriptWords(textToSpeak);
              if (replyNorm) {
                const replyNow = Date.now();
                const estReplyMs = Math.max(1400, Math.min(20000, replyNorm.length * 78 + 800));
                sessionObj.recentSpokenUtterances.push({
                  norm: replyNorm,
                  words: replyNorm.split(' ').filter(Boolean),
                  spokenAt: replyNow,
                  playbackEndAt: replyNow + estReplyMs,
                });
                if (sessionObj.recentSpokenUtterances.length > 10) {
                  sessionObj.recentSpokenUtterances.shift();
                }
              }
              safeSend({
                type: 'agent_transcript',
                speaker: 'agent',
                text: textToSpeak,
                sttProvider: sessionObj.sttProvider,
                voiceModel: activeAgent.auraVoiceModel,
              });
              if (activeAgent.voiceEngine === 'cloned-voice' && activeAgent.voiceProvider && activeAgent.voiceId) {
                effectiveVoiceProvider = activeAgent.voiceProvider;
                effectiveVoiceId = activeAgent.voiceId;
                effectiveBaseVoice = activeAgent.baseVoiceName || sessionObj.baseVoiceName;
              } else {
                effectiveVoiceProvider = 'deepgram-aura';
                effectiveVoiceId = activeAgent.auraVoiceModel || 'aura-2-thalia-en';
              }
            }

            const hasConfiguredCloneProvider =
              (effectiveVoiceProvider === 'deepgram-aura' && Boolean(getDeepgramApiKey())) ||
              (Boolean(effectiveVoiceId) &&
                ((effectiveVoiceProvider === 'fish-audio' && Boolean(process.env.FISH_AUDIO_API_KEY)) ||
                  (effectiveVoiceProvider === 'cartesia' && Boolean(process.env.CARTESIA_API_KEY)) ||
                  (effectiveVoiceProvider === 'elevenlabs' && Boolean(process.env.ELEVENLABS_API_KEY)) ||
                  (effectiveVoiceProvider === 'self-hosted' && Boolean(process.env.SELF_HOSTED_TTS_URL))));
            if (!hasConfiguredCloneProvider) {
              await syncActiveClonedVoiceFromDb();
            }
            const result = await streamTextToCallAndBrowser({
              text: textToSpeak,
              voiceProvider: effectiveVoiceProvider,
              voiceId: effectiveVoiceId,
              stylePrompt: sessionObj.stylePrompt,
              baseVoiceName: effectiveBaseVoice,
              callSid: sessionObj.callSid,
              baseUrl: sessionObj.baseUrl,
              browserWs: ws,
              sendPreviewToBrowser: sessionObj.mode === 'local-preview' || sessionObj.monitorSelf,
              signal: abortCtrl.signal,
              continueTurn,
              cartesiaBridge: sessionObj.cartesiaBridge,
              elevenLabsBridge: sessionObj.elevenLabsBridge,
              deepgramAuraBridge: sessionObj.deepgramAuraBridge,
            });
            const pacerRemainingMs = twilioLiveStreams.get(sessionObj.callSid)?.pacer.getRemainingMs() || 0;
            if (result.aborted || abortCtrl.signal.aborted || myEpoch !== sessionObj.synthesisEpoch) {
              safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
              return;
            }
            if (recentEntry) {
              const actualDurationMs = Math.max(400, result.audioDurationMs || 0);
              recentEntry.playbackEndAt = Math.max(
                recentEntry.playbackEndAt,
                synthStartedAt + actualDurationMs + 450,
                Date.now() + pacerRemainingMs + 350,
              );
            }
            if (sessionObj.mode === 'pstn') {
              markOutboundEchoGuard(sessionObj.callSid, Math.max(220, pacerRemainingMs + 220));
            }
            safeSend({
              type: 'spoken',
              text: textToSpeak,
              provider: result.provider,
              estimatedCostCents: result.estimatedCostCents,
              audioDurationMs: result.audioDurationMs,
              pacerRemainingMs,
            });
          } catch (err) {
            if (abortCtrl.signal.aborted || sessionObj.closed || myEpoch !== sessionObj.synthesisEpoch) {
              safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
              return;
            }
            const formatted = formatFriendlyError(err, 'Live cloned voice synthesis failed.');
            safeSend({ type: 'error', message: formatted.message });
          } finally {
            sessionObj.ttsInFlightCount = Math.max(0, sessionObj.ttsInFlightCount - 1);
            if (sessionObj.activeTtsAbort === abortCtrl) {
              sessionObj.activeTtsAbort = null;
            }
          }
        };
        const queuedRun = sessionObj.ttsChain.then(runSynthesis, runSynthesis);
        sessionObj.ttsChain = queuedRun.catch(() => {});
        await queuedRun;
      };

      const closeGeminiLiveStt = (clearPendingAudio = true) => {
        if (sessionObj.flushTimer) {
          clearTimeout(sessionObj.flushTimer);
          sessionObj.flushTimer = null;
        }
        if (sessionObj.finalWaitTimer) {
          clearTimeout(sessionObj.finalWaitTimer);
          sessionObj.finalWaitTimer = null;
        }
        if (sessionObj.turnResetTimer) {
          clearTimeout(sessionObj.turnResetTimer);
          sessionObj.turnResetTimer = null;
        }
        sessionObj.sttGeneration += 1;
        sessionObj.connectingGeneration = null;
        sessionObj.pendingTextBuffer = '';
        sessionObj.latestInterimText = '';
        sessionObj.turnSpokenNorm = '';
        sessionObj.turnSpokenLocked = false;
        sessionObj.turnAudioSent = false;
        sessionObj.seenTurnCompleteSinceAudio = false;
        sessionObj.pendingTurnReset = false;
        sessionObj.turnEndedAt = 0;
        if (clearPendingAudio) {
          sessionObj.pendingPcmQueue = [];
        }
        clearRawPcmBuffer();
        if (sessionObj.geminiSession) {
          try {
            sessionObj.geminiSession.close();
          } catch {
            // ignore
          }
          sessionObj.geminiSession = null;
        }
      };

      const rotateGeminiLiveStt = () => {
        if (sessionObj.closed || sessionObj.engine !== 'streaming-stt-tts') return;
        closeGeminiLiveStt(false);
        void ensureGeminiLiveStt();
      };

      const ensureGeminiLiveStt = async () => {
        if (
          sessionObj.closed ||
          sessionObj.engine !== 'streaming-stt-tts' ||
          sessionObj.geminiSttFailed ||
          sessionObj.geminiSession ||
          sessionObj.connectingGeneration === sessionObj.sttGeneration ||
          !process.env.GEMINI_API_KEY
        ) {
          return;
        }
        const myGen = sessionObj.sttGeneration;
        sessionObj.connectingGeneration = myGen;
        const connectStartedAt = Date.now();
        let receivedAnyServerMsg = false;
        try {
          const gSession = await liveAi.live.connect({
            model: 'gemini-3.5-transcribe-live',
            config: {
              responseModalities: [Modality.TEXT],
              inputAudioTranscription: {},
            },
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (
                  sessionObj.closed ||
                  sessionObj.engine !== 'streaming-stt-tts' ||
                  myGen !== sessionObj.sttGeneration
                ) {
                  return;
                }
                receivedAnyServerMsg = true;
                sessionObj.geminiSttConsecutiveFailures = 0;
                const content = message.serverContent;
                if (!sessionObj.turnSpokenLocked && content?.interimInputTranscription?.text) {
                  let cleanInterim = sanitizeTranscriptPhrase(content.interimInputTranscription.text);
                  if (cleanInterim && sessionObj.turnSpokenNorm) {
                    cleanInterim = sanitizeTranscriptPhrase(
                      stripLeadingSpokenPrefix(cleanInterim, sessionObj.turnSpokenNorm),
                    );
                  }
                  if (cleanInterim) {
                    sessionObj.latestInterimText = cleanInterim;
                    safeSend({
                      type: 'interim_transcript',
                      text: sessionObj.latestInterimText,
                    });
                  } else {
                    sessionObj.latestInterimText = '';
                    if (!sessionObj.pendingTextBuffer) {
                      safeSend({ type: 'interim_transcript', text: '' });
                    }
                  }
                }
                if (!sessionObj.turnSpokenLocked && content?.inputTranscription?.text) {
                  let chunk = sanitizeTranscriptPhrase(content.inputTranscription.text);
                  if (chunk && sessionObj.turnSpokenNorm) {
                    chunk = sanitizeTranscriptPhrase(
                      stripLeadingSpokenPrefix(chunk, sessionObj.turnSpokenNorm),
                    );
                  }
                  if (chunk) {
                    sessionObj.latestInterimText = '';
                    sessionObj.pendingTextBuffer = mergeTranscriptChunk(
                      sessionObj.pendingTextBuffer,
                      chunk,
                    );
                    safeSend({ type: 'interim_transcript', text: sessionObj.pendingTextBuffer });
                    if (sessionObj.finalWaitTimer) {
                      clearTimeout(sessionObj.finalWaitTimer);
                      sessionObj.finalWaitTimer = null;
                    }
                    if (sessionObj.flushTimer) clearTimeout(sessionObj.flushTimer);
                    const buf = sessionObj.pendingTextBuffer;
                    const endsWithSentence = /[.!?]$/.test(buf);
                    const longClauseBoundary = buf.length >= 65 && /[,;:—]$/.test(buf);
                    const longBreathSplit = buf.length >= 120;
                    const delayMs = sessionObj.pendingTurnReset
                      ? 25
                      : endsWithSentence
                        ? 30
                        : longClauseBoundary || longBreathSplit
                          ? 50
                          : 180;
                    sessionObj.flushTimer = setTimeout(() => {
                      void flushTranscriptToVoice();
                    }, delayMs);
                  } else {
                    sessionObj.latestInterimText = '';
                  }
                }
                const vaType =
                  (message.voiceActivity as { type?: string; voiceActivityType?: string } | undefined)?.type ||
                  (message.voiceActivity as { voiceActivityType?: string } | undefined)?.voiceActivityType;
                const turnFinished = Boolean(content?.generationComplete || content?.turnComplete);
                if (turnFinished) {
                  sessionObj.seenTurnCompleteSinceAudio = true;
                }
                if (
                  !sessionObj.turnSpokenLocked &&
                  (vaType === 'ACTIVITY_END' || turnFinished) &&
                  (sessionObj.pendingTextBuffer.trim() || sessionObj.latestInterimText.trim())
                ) {
                  if (turnFinished && sessionObj.pendingTurnReset) {
                    const phraseSnapshot = (
                      sessionObj.pendingTextBuffer || sessionObj.latestInterimText
                    ).trim();
                    void flushTranscriptToVoice(phraseSnapshot || undefined);
                    rotateGeminiLiveStt();
                    return;
                  }
                  if (sessionObj.flushTimer) clearTimeout(sessionObj.flushTimer);
                  sessionObj.flushTimer = setTimeout(() => {
                    void flushTranscriptToVoice();
                  }, 20);
                }
                if (turnFinished && sessionObj.pendingTurnReset) {
                  rotateGeminiLiveStt();
                }
              },
              onerror: (err) => {
                console.warn('Gemini Live STT error:', err);
                if (myGen === sessionObj.sttGeneration) {
                  sessionObj.geminiSession = null;
                }
              },
              onclose: () => {
                if (myGen === sessionObj.sttGeneration) {
                  sessionObj.geminiSession = null;
                  if (!receivedAnyServerMsg && Date.now() - connectStartedAt < 2500) {
                    sessionObj.geminiSttConsecutiveFailures += 1;
                    if (sessionObj.geminiSttConsecutiveFailures >= 2 && !sessionObj.closed) {
                      sessionObj.geminiSttFailed = true;
                      safeSend({
                        type: 'stt_fallback',
                        message: 'Using low-latency phrase streaming fallback.',
                      });
                    }
                  }
                }
              },
            },
          });
          if (
            sessionObj.closed ||
            sessionObj.engine !== 'streaming-stt-tts' ||
            myGen !== sessionObj.sttGeneration
          ) {
            try {
              gSession.close();
            } catch {
              // ignore
            }
          } else {
            sessionObj.geminiSession = gSession;
            // Flush any audio buffered while Live STT handshake was connecting
            while (sessionObj.pendingPcmQueue.length > 0) {
              const queued = sessionObj.pendingPcmQueue.shift();
              if (queued) {
                sessionObj.turnAudioSent = true;
                sessionObj.seenTurnCompleteSinceAudio = false;
                gSession.sendRealtimeInput({
                  audio: { data: queued, mimeType: 'audio/pcm;rate=16000' },
                });
              }
            }
            safeSend({ type: 'stt_ready', engine: sessionObj.engine });
          }
        } catch (err) {
          console.warn('Could not open gemini-3.5-transcribe-live session:', err);
          if (myGen === sessionObj.sttGeneration) {
            sessionObj.geminiSttConsecutiveFailures += 1;
            sessionObj.geminiSttFailed = true;
            safeSend({
              type: 'stt_fallback',
              message: 'Using low-latency phrase streaming fallback.',
            });
          }
        } finally {
          if (sessionObj.connectingGeneration === myGen) {
            sessionObj.connectingGeneration = null;
          }
        }
      };

      const closeDeepgramLiveStt = () => {
        if (sessionObj.dgReconnectTimer) {
          clearTimeout(sessionObj.dgReconnectTimer);
          sessionObj.dgReconnectTimer = null;
        }
        if (sessionObj.dgKeepAliveTimer) {
          clearInterval(sessionObj.dgKeepAliveTimer);
          sessionObj.dgKeepAliveTimer = null;
        }
        if (sessionObj.dgFlushTimer) {
          clearTimeout(sessionObj.dgFlushTimer);
          sessionObj.dgFlushTimer = null;
        }
        if (sessionObj.dgFinalWaitTimer) {
          clearTimeout(sessionObj.dgFinalWaitTimer);
          sessionObj.dgFinalWaitTimer = null;
        }
        const closingTier = sessionObj.dgTier;
        sessionObj.dgConnecting = false;
        sessionObj.dgReady = false;
        sessionObj.dgFluxTurnActive = false;
        sessionObj.dgFluxTurnIndex = null;
        sessionObj.dgSpokenTurnIndices.clear();
        sessionObj.dgEagerWarmSent = false;
        sessionObj.dgPendingPcmQueue = [];
        dgOutBuf = Buffer.alloc(0);
        sessionObj.dgFinalBuffer = '';
        sessionObj.dgTurnConsumedNorm = '';
        sessionObj.dgTurnLastTranscript = '';
        sessionObj.dgFinalizePending = false;
        sessionObj.dgAudioSinceFlush = false;
        sessionObj.dgLastAudioSentAt = 0;
        sessionObj.dgWaitSpokenWords = [];
        sessionObj.dgWaitSpokenAt = 0;
        sessionObj.latestInterimText = '';
        if (sessionObj.dgWs) {
          const oldDg = sessionObj.dgWs;
          sessionObj.dgWs = null;
          try {
            if (closingTier !== 'flux' && oldDg.readyState === WebSocket.OPEN) {
              oldDg.send(JSON.stringify({ type: 'CloseStream' }));
            }
            oldDg.close();
          } catch {
            // ignore
          }
        }
      };

      const markFluxTurnSpoken = (turnIndex: number | null) => {
        if (typeof turnIndex !== 'number') return;
        sessionObj.dgSpokenTurnIndices.add(turnIndex);
        if (sessionObj.dgSpokenTurnIndices.size > 50) {
          const oldest = sessionObj.dgSpokenTurnIndices.values().next().value;
          if (typeof oldest === 'number') sessionObj.dgSpokenTurnIndices.delete(oldest);
        }
      };

      const warmActiveTtsBridge = () => {
        if (sessionObj.voiceProvider === 'cartesia' && sessionObj.cartesiaBridge) {
          sessionObj.cartesiaBridge.warmUp();
        } else if (
          sessionObj.voiceProvider === 'elevenlabs' &&
          sessionObj.voiceId &&
          sessionObj.elevenLabsBridge
        ) {
          sessionObj.elevenLabsBridge.warmUp(sessionObj.voiceId);
        } else if (
          sessionObj.deepgramAuraBridge &&
          (Date.now() < geminiTtsCooldownUntil || !process.env.GEMINI_API_KEY)
        ) {
          sessionObj.deepgramAuraBridge.warmUp(mapBaseVoiceToDeepgramAura(sessionObj.baseVoiceName).primary);
        }
      };

      const flushDeepgramBuffer = (
        continueTurn = false,
        explicitFluxTurnIdx: number | null | undefined = undefined,
      ) => {
        if (sessionObj.dgFlushTimer) {
          clearTimeout(sessionObj.dgFlushTimer);
          sessionObj.dgFlushTimer = null;
        }
        if (sessionObj.dgFinalWaitTimer) {
          clearTimeout(sessionObj.dgFinalWaitTimer);
          sessionObj.dgFinalWaitTimer = null;
        }
        sessionObj.dgFinalizePending = false;
        sessionObj.dgAudioSinceFlush = false;
        const phraseToSpeak = sessionObj.dgFinalBuffer.trim();
        sessionObj.dgFinalBuffer = '';
        if (!continueTurn) {
          sessionObj.latestInterimText = '';
          sessionObj.dgEagerWarmSent = false;
          // Only mark a Flux turn_index spoken when EndOfTurn explicitly finished that turn;
          // blacklisting an open turn_index would silently drop Turn 2+ if Flux keeps the turn open.
          if (typeof explicitFluxTurnIdx === 'number') {
            markFluxTurnSpoken(explicitFluxTurnIdx);
          }
        }
        clearRawPcmBuffer();
        if (!phraseToSpeak) {
          if (!continueTurn) {
            sessionObj.cartesiaBridge?.finishActiveContext();
            safeSend({ type: 'interim_transcript', text: '' });
          }
          return;
        }
        const norm = normalizeTranscriptWords(phraseToSpeak);
        if (
          norm &&
          norm === sessionObj.lastDeepgramSpokenNorm &&
          Date.now() - sessionObj.lastDeepgramSpokenAt < 1800
        ) {
          if (!continueTurn) {
            safeSend({ type: 'interim_transcript', text: '' });
          }
          return;
        }
        if (norm) {
          sessionObj.lastDeepgramSpokenNorm = norm;
          sessionObj.lastDeepgramSpokenAt = Date.now();
        }
        void flushTranscriptToVoice(phraseToSpeak, { continueTurn });
      };

      const splitCompletedClause = (
        input: string,
        sentenceOnly = false,
      ): { clause: string; remainder: string } | null => {
        const trimmed = input.trim();
        if (trimmed.length < (sentenceOnly ? 24 : 18)) return null;
        // Do not split right after a standalone leading laugh so "[laughter] wait a second" speaks in one breath
        const sentenceMatch = sentenceOnly
          ? /^(.{20,}?[.!?])\s+(\S.*)$/.exec(trimmed)
          : /^(.{14,}?[.!?])\s+(.+)$/.exec(trimmed);
        if (sentenceMatch && !/^\[laughter\][.!?]?$/i.test(sentenceMatch[1].trim())) {
          return {
            clause: sentenceMatch[1].trim(),
            remainder: sentenceMatch[2].trim(),
          };
        }
        if (sentenceOnly) return null;
        // Split continuous unpunctuated speech at natural comma/semicolon clauses early (~68 chars) for faster streaming TTFB
        if (trimmed.length >= 68) {
          const commaMatch = /^(.{36,}?[,;:])\s+(.+)$/.exec(trimmed);
          if (commaMatch) {
            return {
              clause: commaMatch[1].trim(),
              remainder: commaMatch[2].trim(),
            };
          }
        }
        return null;
      };

      const ensureDeepgramLiveStt = () => {
        const dgKey = getDeepgramApiKey();
        if (
          !dgKey ||
          sessionObj.dgDisabled ||
          sessionObj.dgFatalError ||
          sessionObj.closed ||
          sessionObj.engine !== 'streaming-stt-tts' ||
          sessionObj.dgWs ||
          sessionObj.dgConnecting
        ) {
          return;
        }
        if (sessionObj.dgReconnectTimer) {
          clearTimeout(sessionObj.dgReconnectTimer);
          sessionObj.dgReconnectTimer = null;
        }
        const tiers = ['nova-3', 'flux', 'nova-2'] as const;
        const sttLang = sessionObj.dgLanguage || 'multi';
        const baseLang = sttLang.split('-')[0].toLowerCase();
        const isEnglish = baseLang === 'en';
        const isMulti = sttLang.toLowerCase() === 'multi';
        const fluxSupportedNonEn = new Set([
          'es', 'fr', 'de', 'hi', 'ru', 'pt', 'ja', 'it', 'nl', 'tr', 'ko', 'pl', 'id', 'sv', 'vi', 'uk',
        ]);
        if (
          tiers[Math.min(sessionObj.dgModelIndex, tiers.length - 1)] === 'flux' &&
          !isEnglish &&
          !isMulti &&
          !fluxSupportedNonEn.has(baseLang)
        ) {
          sessionObj.dgModelIndex = 2;
        }
        const activeTier = tiers[Math.min(sessionObj.dgModelIndex, tiers.length - 1)];
        sessionObj.dgTier = activeTier;
        const mipOptOut = (process.env.DEEPGRAM_MIP_OPT_OUT || '').toLowerCase() === 'true';
        const query = new URLSearchParams();
        if (activeTier === 'flux') {
          query.set('model', isEnglish ? 'flux-general-en' : 'flux-general-multi');
          if (!isEnglish && !isMulti && fluxSupportedNonEn.has(baseLang)) {
            query.set('language_hint', baseLang);
          }
          query.set('encoding', 'linear16');
          query.set('sample_rate', '16000');
          // Deepgram's official Push-to-Talk mode uses eot_threshold=1.0 so Flux only closes on ForceEndTurn
          query.set('eot_threshold', sessionObj.dgPttMode ? '1.0' : '0.7');
          if (!sessionObj.dgPttMode) {
            query.set('eager_eot_threshold', '0.5');
            query.set('eot_timeout_ms', '2800');
          }
        } else {
          query.set('model', activeTier);
          query.set('language', isMulti ? 'multi' : sttLang);
          query.set('encoding', 'linear16');
          query.set('sample_rate', '16000');
          query.set('channels', '1');
          query.set('interim_results', 'true');
          // Keep raw verbatim words/numbers rather than rewriting casual speech or non-English phrasing
          query.set('smart_format', 'false');
          query.set('numerals', 'false');
          query.set('endpointing', sessionObj.dgPttMode ? 'false' : '450');
          if (!sessionObj.dgPttMode) {
            query.set('utterance_end_ms', '1100');
          }
          query.set('vad_events', 'true');
          query.set('punctuate', 'true');
          query.set('filler_words', 'false');
        }
        if (mipOptOut) {
          query.set('mip_opt_out', 'true');
        }
        if (activeTier === 'flux' || activeTier === 'nova-3') {
          let estTokens = 0;
          let addedTerms = 0;
          for (const term of sessionObj.dgKeyterms) {
            if (addedTerms >= 100) break;
            const words = term.split(/[\s'-]+/).filter(Boolean).length;
            const tokenCost = Math.max(1, Math.ceil(words * 1.45) + 1);
            if (estTokens + tokenCost > 440) break;
            query.append('keyterm', term);
            estTokens += tokenCost;
            addedTerms += 1;
          }
        }
        const initialKeytermsCount = sessionObj.dgKeyterms.length;
        const dgUrl =
          activeTier === 'flux'
            ? `wss://api.deepgram.com/v2/listen?${query.toString()}`
            : `wss://api.deepgram.com/v1/listen?${query.toString()}`;

        sessionObj.dgConnecting = true;
        const dgSocket = new WebSocket(dgUrl, {
          headers: { Authorization: `Token ${dgKey}` },
        });
        sessionObj.dgWs = dgSocket;
        let openedOnce = false;
        let openedAt = 0;
        let receivedApiError = false;
        let fatalAuthError = false;
        const fluxKeepAliveSilence = Buffer.alloc(2560); // 80ms @ 16kHz mono PCM16 silence

        dgSocket.on('open', () => {
          if (sessionObj.closed || sessionObj.engine !== 'streaming-stt-tts' || sessionObj.dgWs !== dgSocket) {
            try {
              dgSocket.close();
            } catch {
              // ignore
            }
            return;
          }
          openedOnce = true;
          openedAt = Date.now();
          sessionObj.dgConnecting = false;
          sessionObj.dgReady = true;
          sessionObj.dgReconnectAttempts = 0;
          sessionObj.dgFluxTurnActive = false;
          sessionObj.dgFluxTurnIndex = null;
          // Fresh WS starts Flux turn_index back at 0; clear prior socket's spoken set so Turn 0 is never dropped
          sessionObj.dgSpokenTurnIndices.clear();
          sessionObj.dgTurnConsumedNorm = '';
          sessionObj.dgTurnLastTranscript = '';
          sessionObj.dgEagerWarmSent = false;
          sessionObj.dgLastAudioSentAt = Date.now();
          // If client config delivered keyterms while the Flux socket was still handshaking, apply them now
          if (
            activeTier === 'flux' &&
            sessionObj.dgKeyterms.length > 0 &&
            initialKeytermsCount === 0
          ) {
            try {
              dgSocket.send(
                JSON.stringify({ type: 'Configure', keyterms: sessionObj.dgKeyterms }),
              );
            } catch {
              // ignore
            }
          }
          if (sessionObj.dgKeepAliveTimer) clearInterval(sessionObj.dgKeepAliveTimer);
          sessionObj.dgKeepAliveTimer = setInterval(() => {
            if (dgSocket.readyState === WebSocket.OPEN) {
              try {
                if (activeTier === 'flux') {
                  // Deepgram /v2/listen rejects JSON KeepAlive; send WS ping AND a short silent PCM frame
                  // during pauses/PTT/mute so Deepgram's 10s audio-inactivity clock (NET-0001) never closes the stream.
                  dgSocket.ping();
                  if (Date.now() - sessionObj.dgLastAudioSentAt >= 2000) {
                    dgSocket.send(fluxKeepAliveSilence);
                    sessionObj.dgLastAudioSentAt = Date.now();
                  }
                } else {
                  dgSocket.send(JSON.stringify({ type: 'KeepAlive' }));
                }
              } catch {
                // ignore
              }
            }
          }, activeTier === 'flux' ? 2500 : 4500);
          while (sessionObj.dgPendingPcmQueue.length > 0 && dgSocket.readyState === WebSocket.OPEN) {
            const buf = sessionObj.dgPendingPcmQueue.shift();
            if (buf && buf.length > 0) {
              dgSocket.send(buf);
              sessionObj.dgLastAudioSentAt = Date.now();
            }
          }
          safeSend({
            type: 'stt_ready',
            engine: sessionObj.engine,
            provider: `deepgram-${activeTier}`,
            deepgramTier: activeTier,
          });
        });

        dgSocket.on('message', (raw) => {
          if (sessionObj.closed || sessionObj.engine !== 'streaming-stt-tts' || sessionObj.dgWs !== dgSocket) {
            return;
          }
          try {
            const msg = JSON.parse(raw.toString()) as {
              type?: string;
              event?: string;
              turn_index?: number;
              transcript?: string;
              words?: DeepgramWordInfo[];
              end_of_turn_confidence?: number;
              trigger?: string;
              error?: string;
              err_msg?: string;
              description?: string;
              code?: string;
              is_final?: boolean;
              speech_final?: boolean;
              from_finalize?: boolean;
              channel?: { alternatives?: Array<DeepgramAlternativeInfo> };
            };

            if (msg.type === 'Warning') {
              return;
            }

            if (msg.type === 'Error' || msg.error || msg.err_msg) {
              const errCode = String(msg.code || '');
              const errDesc = String(msg.description || msg.err_msg || msg.error || '');
              // Benign Flux turn-state or dynamic-configure warnings/errors must NOT kill the live STT socket
              if (
                /FORCE_END_TURN_NO_ACTIVE_TURN|NO_ACTIVE_TURN/i.test(errCode) ||
                /FORCE_END_TURN_NO_ACTIVE_TURN|no active turn/i.test(errDesc)
              ) {
                sessionObj.dgFluxTurnActive = false;
                return;
              }
              if (/CONFIGURE|KEYTERM/i.test(errCode) || /configure|keyterm/i.test(errDesc)) {
                console.warn(`Deepgram (${activeTier}) non-fatal configure warning:`, errCode || errDesc);
                return;
              }
              receivedApiError = true;
              if (/\b(401|403|unauthorized|forbidden|invalid.*key)\b/i.test(errDesc)) {
                fatalAuthError = true;
              }
              console.warn(`Deepgram (${activeTier}) error frame:`, errCode || errDesc);
              try {
                dgSocket.close();
              } catch {
                // ignore
              }
              return;
            }

            if (activeTier === 'flux' && msg.type === 'TurnInfo') {
              const msgTurnIdx = typeof msg.turn_index === 'number' ? msg.turn_index : null;
              if (msgTurnIdx !== null && sessionObj.dgSpokenTurnIndices.has(msgTurnIdx)) {
                return;
              }
              if (msgTurnIdx !== null && msgTurnIdx !== sessionObj.dgFluxTurnIndex) {
                sessionObj.dgFluxTurnIndex = msgTurnIdx;
                sessionObj.dgTurnConsumedNorm = '';
                sessionObj.dgTurnLastTranscript = '';
                sessionObj.dgEagerWarmSent = false;
              }

              let cleanTurnText = cleanDeepgramAlternative({
                transcript: msg.transcript,
                words: msg.words,
                // Flux TurnInfo.end_of_turn_confidence measures turn completion, NOT word recognition accuracy
                confidence: 1,
              });

              if (sessionObj.dgWaitSpokenWords.length > 0) {
                if (Date.now() - sessionObj.dgWaitSpokenAt >= 1400) {
                  sessionObj.dgWaitSpokenWords = [];
                } else if (cleanTurnText) {
                  cleanTurnText = sanitizeTranscriptPhrase(
                    consumeSpokenPrefixWords(cleanTurnText, sessionObj.dgWaitSpokenWords),
                  );
                }
              }

              if (cleanTurnText && sessionObj.dgTurnConsumedNorm) {
                const consumedWords = sessionObj.dgTurnConsumedNorm.split(' ').filter(Boolean);
                cleanTurnText = sanitizeTranscriptPhrase(
                  consumeSpokenPrefixWords(cleanTurnText, consumedWords),
                );
              }

              const combinedTurnText =
                sessionObj.dgFinalBuffer && cleanTurnText
                  ? mergeTranscriptChunk(sessionObj.dgFinalBuffer, cleanTurnText)
                  : sessionObj.dgFinalBuffer || cleanTurnText;

              if (msg.event === 'EagerEndOfTurn') {
                sessionObj.dgFluxTurnActive = true;
                if (!sessionObj.dgEagerWarmSent) {
                  sessionObj.dgEagerWarmSent = true;
                  warmActiveTtsBridge();
                }
                sessionObj.latestInterimText = combinedTurnText;
                sessionObj.dgTurnLastTranscript = combinedTurnText;
                safeSend({ type: 'interim_transcript', text: combinedTurnText });
                return;
              }

              if (msg.event === 'TurnResumed') {
                sessionObj.dgFluxTurnActive = true;
                sessionObj.dgEagerWarmSent = false;
                sessionObj.latestInterimText = combinedTurnText;
                sessionObj.dgTurnLastTranscript = combinedTurnText;
                safeSend({ type: 'interim_transcript', text: combinedTurnText });
                return;
              }

              if (msg.event === 'StartOfTurn' || msg.event === 'Update') {
                sessionObj.dgFluxTurnActive = true;
                if (sessionObj.dgFlushTimer) {
                  clearTimeout(sessionObj.dgFlushTimer);
                  sessionObj.dgFlushTimer = null;
                }
                // Never synthesize from unstable mid-turn Flux Update hypotheses — wait for EndOfTurn
                // so word revisions never fail prefix matching and re-speak/stammer the same sentence.
                sessionObj.latestInterimText = combinedTurnText;
                sessionObj.dgTurnLastTranscript = combinedTurnText;
                safeSend({ type: 'interim_transcript', text: combinedTurnText });
                return;
              }

              if (msg.event === 'EndOfTurn') {
                const wasFinalizePending = Boolean(sessionObj.dgFinalizePending || sessionObj.dgFinalWaitTimer);
                sessionObj.dgFluxTurnActive = false;
                sessionObj.dgTurnConsumedNorm = '';
                sessionObj.dgTurnLastTranscript = '';
                sessionObj.latestInterimText = '';
                sessionObj.dgEagerWarmSent = false;
                if (sessionObj.dgFinalWaitTimer) {
                  clearTimeout(sessionObj.dgFinalWaitTimer);
                  sessionObj.dgFinalWaitTimer = null;
                }
                sessionObj.dgFinalizePending = false;
                sessionObj.dgFinalBuffer = combinedTurnText.trim();

                if (!sessionObj.dgFinalBuffer) {
                  if (typeof msgTurnIdx === 'number') {
                    markFluxTurnSpoken(msgTurnIdx);
                  }
                  sessionObj.cartesiaBridge?.finishActiveContext();
                  safeSend({ type: 'interim_transcript', text: '' });
                  return;
                }
                const endTurnIdx = typeof msgTurnIdx === 'number' ? msgTurnIdx : sessionObj.dgFluxTurnIndex;
                const isLaughOnly = /^\[laughter\]$/i.test(sessionObj.dgFinalBuffer);
                if (isLaughOnly && msg.trigger !== 'manual' && !wasFinalizePending) {
                  if (sessionObj.dgFlushTimer) clearTimeout(sessionObj.dgFlushTimer);
                  safeSend({ type: 'interim_transcript', text: sessionObj.dgFinalBuffer });
                  sessionObj.dgFlushTimer = setTimeout(() => {
                    flushDeepgramBuffer(false, endTurnIdx);
                  }, 680);
                } else {
                  flushDeepgramBuffer(false, endTurnIdx);
                }
                return;
              }
              return;
            }

            if (msg.type === 'Results') {
              const alt0 = msg.channel?.alternatives?.[0];
              let rawText = cleanDeepgramAlternative(alt0);
              if (!msg.is_final) {
                sessionObj.latestInterimText = rawText;
                const preview = [sessionObj.dgFinalBuffer, rawText].filter(Boolean).join(' ').trim();
                safeSend({ type: 'interim_transcript', text: preview });
                return;
              }

              sessionObj.latestInterimText = '';
              if (sessionObj.dgWaitSpokenWords.length > 0) {
                if (Date.now() - sessionObj.dgWaitSpokenAt >= 1400) {
                  sessionObj.dgWaitSpokenWords = [];
                } else if (rawText) {
                  rawText = sanitizeTranscriptPhrase(
                    consumeSpokenPrefixWords(rawText, sessionObj.dgWaitSpokenWords),
                  );
                }
              }

              if (rawText) {
                sessionObj.dgFinalBuffer = sessionObj.dgFinalBuffer
                  ? mergeTranscriptChunk(sessionObj.dgFinalBuffer, rawText)
                  : rawText;
                safeSend({ type: 'interim_transcript', text: sessionObj.dgFinalBuffer });
              }

              if (sessionObj.dgFinalWaitTimer || sessionObj.dgFinalizePending) {
                if (msg.from_finalize || (!sessionObj.dgPttMode && msg.speech_final)) {
                  flushDeepgramBuffer(false);
                }
                return;
              }

              // In Push-to-Talk mode, hold finalized Nova segments until the button is released (from_finalize)
              if (sessionObj.dgPttMode) {
                if (msg.from_finalize) {
                  flushDeepgramBuffer(false);
                }
                return;
              }

              const buf = sessionObj.dgFinalBuffer.trim();
              if (!buf) {
                safeSend({ type: 'interim_transcript', text: '' });
                return;
              }

              // Only split Nova finalized chunks on completed sentences (never chop mid-sentence at commas)
              const split = !msg.speech_final && !msg.from_finalize ? splitCompletedClause(buf, true) : null;
              if (split && split.clause) {
                sessionObj.dgFinalBuffer = split.clause;
                flushDeepgramBuffer(true);
                sessionObj.dgFinalBuffer = split.remainder;
                if (split.remainder) {
                  safeSend({ type: 'interim_transcript', text: split.remainder });
                  if (sessionObj.dgFlushTimer) clearTimeout(sessionObj.dgFlushTimer);
                  const remWaitMs = /^\[laughter\]$/i.test(split.remainder.trim())
                    ? 760
                    : /[.!?]$/.test(split.remainder.trim())
                      ? 140
                      : 360;
                  sessionObj.dgFlushTimer = setTimeout(() => {
                    flushDeepgramBuffer(false);
                  }, remWaitMs);
                }
                return;
              }

              const isLaughOnly = /^\[laughter\]$/i.test(buf);
              const shouldFlushNow = Boolean(
                (!isLaughOnly && (msg.speech_final || msg.from_finalize)) ||
                  (isLaughOnly && msg.from_finalize) ||
                  buf.length >= 220,
              );
              if (shouldFlushNow) {
                flushDeepgramBuffer(false);
              } else {
                if (sessionObj.dgFlushTimer) clearTimeout(sessionObj.dgFlushTimer);
                const flushWaitMs = isLaughOnly ? 780 : /[.!?]$/.test(buf) ? 120 : 360;
                sessionObj.dgFlushTimer = setTimeout(() => {
                  flushDeepgramBuffer(false);
                }, flushWaitMs);
              }
            } else if (msg.type === 'UtteranceEnd') {
              if (!sessionObj.dgPttMode && sessionObj.dgFinalBuffer.trim() && !sessionObj.dgFinalizePending) {
                flushDeepgramBuffer(false);
              } else if (!sessionObj.dgPttMode) {
                sessionObj.cartesiaBridge?.finishActiveContext();
              }
            }
          } catch {
            // ignore malformed Deepgram JSON
          }
        });

        dgSocket.on('error', (err) => {
          console.warn(`Deepgram Live STT (${activeTier}) error:`, err.message);
          if (/\b(401|403)\b/.test(err.message)) {
            fatalAuthError = true;
          }
        });

        dgSocket.on('close', () => {
          if (sessionObj.dgKeepAliveTimer) {
            clearInterval(sessionObj.dgKeepAliveTimer);
            sessionObj.dgKeepAliveTimer = null;
          }
          if (sessionObj.dgWs !== dgSocket) return;
          sessionObj.dgWs = null;
          sessionObj.dgConnecting = false;
          sessionObj.dgReady = false;
          if (sessionObj.closed || sessionObj.engine !== 'streaming-stt-tts') return;

          if (fatalAuthError) {
            sessionObj.dgFatalError = true;
            sessionObj.dgDisabled = true;
            if (process.env.GEMINI_API_KEY) {
              safeSend({
                type: 'engine_notice',
                message: 'Deepgram authentication failed (check DEEPGRAM_API_KEY). Switching to Gemini Live STT.',
              });
              void ensureGeminiLiveStt();
            }
            return;
          }

          if ((!openedOnce || receivedApiError) && sessionObj.dgModelIndex < tiers.length - 1) {
            sessionObj.dgModelIndex += 1;
            ensureDeepgramLiveStt();
            return;
          }

          if (openedOnce && !receivedApiError && openedAt > 0 && Date.now() - openedAt >= 4000) {
            sessionObj.dgReconnectAttempts = 0;
          }

          if (openedOnce && !receivedApiError && sessionObj.dgReconnectAttempts < 5) {
            const delayMs = Math.min(2000, 250 * Math.pow(2, sessionObj.dgReconnectAttempts));
            sessionObj.dgReconnectAttempts += 1;
            sessionObj.dgReconnectTimer = setTimeout(() => {
              sessionObj.dgReconnectTimer = null;
              ensureDeepgramLiveStt();
            }, delayMs);
            return;
          }

          // If Flux could not stay connected, step down to Nova-3 before giving up on Deepgram
          if (sessionObj.dgModelIndex < tiers.length - 1) {
            sessionObj.dgModelIndex += 1;
            sessionObj.dgReconnectAttempts = 0;
            ensureDeepgramLiveStt();
            return;
          }

          sessionObj.dgDisabled = true;
          if (process.env.GEMINI_API_KEY) {
            safeSend({
              type: 'engine_notice',
              message:
                'Could not sustain Deepgram streaming WS (check DEEPGRAM_API_KEY). Falling back to Gemini Live STT automatically.',
            });
            void ensureGeminiLiveStt();
          }
        });
      };

      const closeAssemblyAiLiveStt = () => {
        if (sessionObj.aaiReconnectTimer) {
          clearTimeout(sessionObj.aaiReconnectTimer);
          sessionObj.aaiReconnectTimer = null;
        }
        if (sessionObj.aaiKeepAliveTimer) {
          clearInterval(sessionObj.aaiKeepAliveTimer);
          sessionObj.aaiKeepAliveTimer = null;
        }
        if (sessionObj.dgFlushTimer) {
          clearTimeout(sessionObj.dgFlushTimer);
          sessionObj.dgFlushTimer = null;
        }
        if (sessionObj.dgFinalWaitTimer) {
          clearTimeout(sessionObj.dgFinalWaitTimer);
          sessionObj.dgFinalWaitTimer = null;
        }
        sessionObj.aaiConnecting = false;
        sessionObj.aaiReady = false;
        sessionObj.aaiTurnActive = false;
        sessionObj.aaiSpokenTurnOrders.clear();
        sessionObj.dgPendingPcmQueue = [];
        dgOutBuf = Buffer.alloc(0);
        sessionObj.dgFinalBuffer = '';
        sessionObj.dgFinalizePending = false;
        sessionObj.dgAudioSinceFlush = false;
        sessionObj.dgLastAudioSentAt = 0;
        sessionObj.latestInterimText = '';
        if (sessionObj.aaiWs) {
          const oldAai = sessionObj.aaiWs;
          sessionObj.aaiWs = null;
          try {
            if (oldAai.readyState === WebSocket.OPEN) {
              oldAai.send(JSON.stringify({ type: 'Terminate' }));
            }
            oldAai.close();
          } catch {
            // ignore
          }
        }
      };

      const markAaiTurnSpoken = (turnOrder: number | null) => {
        if (typeof turnOrder !== 'number') return;
        sessionObj.aaiSpokenTurnOrders.add(turnOrder);
        if (sessionObj.aaiSpokenTurnOrders.size > 50) {
          const oldest = sessionObj.aaiSpokenTurnOrders.values().next().value;
          if (typeof oldest === 'number') sessionObj.aaiSpokenTurnOrders.delete(oldest);
        }
      };

      const ensureAssemblyAiLiveStt = () => {
        const aaiKey = getAssemblyAiApiKey();
        if (
          !aaiKey ||
          sessionObj.aaiDisabled ||
          sessionObj.aaiFatalError ||
          sessionObj.closed ||
          sessionObj.engine !== 'streaming-stt-tts' ||
          sessionObj.aaiWs ||
          sessionObj.aaiConnecting
        ) {
          return;
        }
        if (sessionObj.aaiReconnectTimer) {
          clearTimeout(sessionObj.aaiReconnectTimer);
          sessionObj.aaiReconnectTimer = null;
        }
        const aaiModels = [
          'assemblyai-stt-3-7-realtime-agent',
          'assemblyai-stt-3-7-realtime',
          '',
        ] as const;
        const selectedModel = aaiModels[Math.min(sessionObj.aaiModelIndex, aaiModels.length - 1)];
        sessionObj.aaiActiveModel = selectedModel || 'default';
        const query = new URLSearchParams();
        query.set('sample_rate', '16000');
        query.set('encoding', 'pcm_s16le');
        query.set('format_turns', 'false');
        if (selectedModel) {
          query.set('speech_model', selectedModel);
        }
        if (sessionObj.dgKeyterms.length > 0) {
          query.set('keyterms_prompt', JSON.stringify(sessionObj.dgKeyterms.slice(0, 100)));
        }
        const aaiUrl = `wss://streaming.assemblyai.com/v3/ws?${query.toString()}`;
        sessionObj.aaiConnecting = true;
        // AssemblyAI v3 requires the raw API key in Authorization header (no Bearer prefix)
        const aaiSocket = new WebSocket(aaiUrl, {
          headers: { Authorization: aaiKey },
        });
        sessionObj.aaiWs = aaiSocket;
        let openedOnce = false;
        let openedAt = 0;
        let receivedApiError = false;
        let fatalAuthError = false;
        const aaiKeepAliveSilence = Buffer.alloc(DG_FLUX_CHUNK_BYTES); // 80ms @ 16kHz PCM16 silence

        aaiSocket.on('open', () => {
          if (
            sessionObj.closed ||
            sessionObj.engine !== 'streaming-stt-tts' ||
            sessionObj.aaiWs !== aaiSocket
          ) {
            try {
              aaiSocket.close();
            } catch {
              // ignore
            }
            return;
          }
          openedOnce = true;
          openedAt = Date.now();
          sessionObj.aaiConnecting = false;
          sessionObj.aaiReady = true;
          sessionObj.aaiReconnectAttempts = 0;
          sessionObj.aaiTurnActive = false;
          sessionObj.aaiSpokenTurnOrders.clear();
          sessionObj.dgLastAudioSentAt = Date.now();
          if (sessionObj.aaiKeepAliveTimer) clearInterval(sessionObj.aaiKeepAliveTimer);
          sessionObj.aaiKeepAliveTimer = setInterval(() => {
            if (aaiSocket.readyState === WebSocket.OPEN) {
              try {
                if (Date.now() - sessionObj.dgLastAudioSentAt >= 2500) {
                  aaiSocket.send(aaiKeepAliveSilence);
                  sessionObj.dgLastAudioSentAt = Date.now();
                }
              } catch {
                // ignore keepalive error
              }
            }
          }, 2500);
          safeSend({
            type: 'stt_ready',
            provider: 'assemblyai',
            sttProvider: 'assemblyai',
            assemblyaiModel: sessionObj.aaiActiveModel,
          });
          while (sessionObj.dgPendingPcmQueue.length > 0 && aaiSocket.readyState === WebSocket.OPEN) {
            const qBuf = sessionObj.dgPendingPcmQueue.shift();
            if (qBuf && qBuf.length > 0) {
              dgOutBuf = dgOutBuf.length === 0 ? qBuf : Buffer.concat([dgOutBuf, qBuf]);
              while (dgOutBuf.length >= DG_FLUX_CHUNK_BYTES) {
                const packet = dgOutBuf.subarray(0, DG_FLUX_CHUNK_BYTES);
                dgOutBuf = dgOutBuf.subarray(DG_FLUX_CHUNK_BYTES);
                aaiSocket.send(packet);
                sessionObj.dgLastAudioSentAt = Date.now();
              }
            }
          }
        });

        aaiSocket.on('message', (data) => {
          if (sessionObj.closed || sessionObj.aaiWs !== aaiSocket) return;
          try {
            const msg = JSON.parse(data.toString()) as {
              type?: string;
              turn_order?: number;
              end_of_turn?: boolean;
              transcript?: string;
              error?: string;
              message?: string;
            };
            if (msg.type === 'Error') {
              receivedApiError = true;
              const errMsg = String(msg.error || msg.message || '');
              console.warn(`AssemblyAI Live STT (${sessionObj.aaiActiveModel}) error frame:`, errMsg);
              if (/unauthor|invalid api|forbidden|401|403/i.test(errMsg)) {
                fatalAuthError = true;
              }
              return;
            }
            if (msg.type === 'Begin' || msg.type === 'Termination') {
              return;
            }
            if (msg.type === 'Turn') {
              const turnOrder = typeof msg.turn_order === 'number' ? msg.turn_order : null;
              if (turnOrder !== null && sessionObj.aaiSpokenTurnOrders.has(turnOrder)) {
                return;
              }
              const cleanText = sanitizeTranscriptPhrase(msg.transcript || '');
              if (!msg.end_of_turn) {
                sessionObj.aaiTurnActive = Boolean(cleanText);
                sessionObj.latestInterimText = cleanText;
                const preview = [sessionObj.dgFinalBuffer, cleanText]
                  .filter(Boolean)
                  .join(' ')
                  .trim();
                safeSend({ type: 'interim_transcript', text: preview });
                return;
              }

              sessionObj.aaiTurnActive = false;
              sessionObj.latestInterimText = '';
              if (cleanText) {
                sessionObj.dgFinalBuffer = sessionObj.dgFinalBuffer
                  ? mergeTranscriptChunk(sessionObj.dgFinalBuffer, cleanText)
                  : cleanText;
              }

              if (turnOrder !== null) {
                markAaiTurnSpoken(turnOrder);
              }

              if (sessionObj.dgPttMode && !sessionObj.dgFinalizePending && !sessionObj.dgFinalWaitTimer) {
                safeSend({ type: 'interim_transcript', text: sessionObj.dgFinalBuffer });
                return;
              }

              flushDeepgramBuffer(false);
            }
          } catch {
            // ignore malformed AssemblyAI JSON
          }
        });

        aaiSocket.on('error', (err) => {
          console.warn(`AssemblyAI Live STT (${sessionObj.aaiActiveModel}) error:`, err.message);
          if (/\b(401|403)\b/.test(err.message)) {
            fatalAuthError = true;
          }
        });

        aaiSocket.on('close', () => {
          if (sessionObj.aaiKeepAliveTimer) {
            clearInterval(sessionObj.aaiKeepAliveTimer);
            sessionObj.aaiKeepAliveTimer = null;
          }
          if (sessionObj.aaiWs !== aaiSocket) return;
          sessionObj.aaiWs = null;
          sessionObj.aaiConnecting = false;
          sessionObj.aaiReady = false;
          if (
            sessionObj.closed ||
            sessionObj.engine !== 'streaming-stt-tts' ||
            sessionObj.sttProvider !== 'assemblyai'
          ) {
            return;
          }

          if (fatalAuthError) {
            sessionObj.aaiFatalError = true;
            sessionObj.aaiDisabled = true;
            if (getDeepgramApiKey() && !sessionObj.dgDisabled) {
              safeSend({
                type: 'engine_notice',
                message: 'AssemblyAI authentication failed (check ASSEMBLYAI_API_KEY). Switching to Deepgram Nova-3.',
              });
              ensureDeepgramLiveStt();
            } else if (process.env.GEMINI_API_KEY) {
              safeSend({
                type: 'engine_notice',
                message: 'AssemblyAI authentication failed (check ASSEMBLYAI_API_KEY). Switching to Gemini Live STT.',
              });
              void ensureGeminiLiveStt();
            }
            return;
          }

          if ((!openedOnce || receivedApiError) && sessionObj.aaiModelIndex < aaiModels.length - 1) {
            sessionObj.aaiModelIndex += 1;
            ensureAssemblyAiLiveStt();
            return;
          }

          if (openedOnce && !receivedApiError && openedAt > 0 && Date.now() - openedAt >= 4000) {
            sessionObj.aaiReconnectAttempts = 0;
          }

          if (openedOnce && !receivedApiError && sessionObj.aaiReconnectAttempts < 5) {
            const delayMs = Math.min(2000, 250 * Math.pow(2, sessionObj.aaiReconnectAttempts));
            sessionObj.aaiReconnectAttempts += 1;
            sessionObj.aaiReconnectTimer = setTimeout(() => {
              sessionObj.aaiReconnectTimer = null;
              ensureAssemblyAiLiveStt();
            }, delayMs);
            return;
          }

          if (sessionObj.aaiModelIndex < aaiModels.length - 1) {
            sessionObj.aaiModelIndex += 1;
            sessionObj.aaiReconnectAttempts = 0;
            ensureAssemblyAiLiveStt();
            return;
          }

          sessionObj.aaiDisabled = true;
          if (getDeepgramApiKey() && !sessionObj.dgDisabled) {
            safeSend({
              type: 'engine_notice',
              message:
                'Could not sustain AssemblyAI streaming WS (check ASSEMBLYAI_API_KEY). Switching to Deepgram Nova-3 automatically.',
            });
            ensureDeepgramLiveStt();
          } else if (process.env.GEMINI_API_KEY) {
            safeSend({
              type: 'engine_notice',
              message:
                'Could not sustain AssemblyAI streaming WS (check ASSEMBLYAI_API_KEY). Falling back to Gemini Live STT automatically.',
            });
            void ensureGeminiLiveStt();
          }
        });
      };

      const usingAssemblyAiStt = () =>
        sessionObj.sttProvider === 'assemblyai' &&
        Boolean(getAssemblyAiApiKey()) &&
        !sessionObj.aaiDisabled;

      const usingDeepgramStt = () =>
        !usingAssemblyAiStt() && Boolean(getDeepgramApiKey()) && !sessionObj.dgDisabled;

      const ensureLiveStt = () => {
        if (usingAssemblyAiStt()) {
          ensureAssemblyAiLiveStt();
        } else if (usingDeepgramStt()) {
          ensureDeepgramLiveStt();
        } else {
          void ensureGeminiLiveStt();
        }
      };

      const closeLiveStt = (clearPendingAudio = true) => {
        closeAssemblyAiLiveStt();
        closeDeepgramLiveStt();
        closeGeminiLiveStt(clearPendingAudio);
      };

      const syncActiveClonedVoiceFromDb = async () => {
        if (!isSupabaseServerConfigured()) return;
        try {
          const admin = getSupabaseAdmin();
          const [walletRes, voicesRes] = await Promise.all([
            admin
              .from('user_wallets')
              .select('active_voice_doc_id')
              .eq('workspace_id', workspace.id)
              .eq('user_id', user.uid)
              .maybeSingle(),
            admin
              .from('cloned_voices')
              .select('*')
              .eq('workspace_id', workspace.id)
              .eq('owner_id', user.uid)
              .order('created_at', { ascending: false }),
          ]);
          const list = (voicesRes.data || []) as Array<Record<string, unknown>>;
          if (list.length === 0) return;

          const currentTarget = (sessionObj.voiceId || '').trim();
          const walletActiveId = String(walletRes.data?.active_voice_doc_id || '').trim();
          const wsActiveId = String(workspace.active_voice_doc_id || '').trim();

          const matched =
            (currentTarget
              ? list.find((v) => v.id === currentTarget || v.voice_id === currentTarget)
              : undefined) ||
            (walletActiveId ? list.find((v) => v.id === walletActiveId) : undefined) ||
            (wsActiveId ? list.find((v) => v.id === wsActiveId) : undefined) ||
            list[0];

          if (!matched) return;
          const nextProvider = String(matched.voice_provider || '').trim();
          const nextVoiceId = String(matched.voice_id || matched.id || '').trim();
          if (nextProvider) sessionObj.voiceProvider = nextProvider;
          if (nextVoiceId) sessionObj.voiceId = nextVoiceId;
          if (!sessionObj.stylePrompt && matched.style_prompt) {
            sessionObj.stylePrompt = String(matched.style_prompt);
          }
          if (matched.base_voice_name) {
            sessionObj.baseVoiceName = String(matched.base_voice_name);
          }
        } catch (err) {
          console.warn('syncActiveClonedVoiceFromDb warning:', err instanceof Error ? err.message : err);
        }
      };

      const resolveVerifiedVoiceForSession = async (): Promise<{
        ok: boolean;
        reason?: string;
        referenceAudioUrl?: string;
      }> => {
        if (!isSupabaseServerConfigured()) {
          return { ok: true };
        }
        try {
          const admin = getSupabaseAdmin(token);
          const { data: wsVoices } = await admin
            .from('cloned_voices')
            .select('*')
            .eq('workspace_id', workspace.id);
          const list = (wsVoices || []) as Array<Record<string, unknown>>;
          const targetId = (sessionObj.voiceId || '').trim();
          let matched = list.find(
            (v) => (targetId && (v.id === targetId || v.voice_id === targetId)),
          );
          if (!matched && !targetId && workspace.active_voice_doc_id) {
            matched = list.find((v) => v.id === workspace.active_voice_doc_id);
          }

          if (!matched) {
            if (targetId && sessionObj.engine === 'rvc-stream') {
              return {
                ok: false,
                reason: 'Selected voice was not found in your voice library.',
              };
            }
            return { ok: true };
          }

          if (matched.owner_id !== user.uid) {
            return {
              ok: false,
              reason: 'Only the owner of a voice can use it in live calls.',
            };
          }
          if (matched.sample_storage_path) {
            const signedUrl = await runWithSupabaseAccessToken(token, () =>
              createSignedVoiceUrl(String(matched.sample_storage_path), 3600),
            );
            sessionObj.rvcReferenceAudioUrl = signedUrl;
            return { ok: true, referenceAudioUrl: signedUrl };
          }
          return { ok: true };
        } catch (err) {
          return {
            ok: false,
            reason: err instanceof Error ? err.message : 'Unable to verify voice ownership.',
          };
        }
      };

      const closeRvcStream = () => {
        if (sessionObj.rvcReconnectTimer) {
          clearTimeout(sessionObj.rvcReconnectTimer);
          sessionObj.rvcReconnectTimer = null;
        }
        if (sessionObj.rvcBurstTimer) {
          clearTimeout(sessionObj.rvcBurstTimer);
          sessionObj.rvcBurstTimer = null;
        }
        if (sessionObj.rvcWatchdogTimer) {
          clearTimeout(sessionObj.rvcWatchdogTimer);
          sessionObj.rvcWatchdogTimer = null;
        }
        if (sessionObj.rvcInitWatchdogTimer) {
          clearTimeout(sessionObj.rvcInitWatchdogTimer);
          sessionObj.rvcInitWatchdogTimer = null;
        }
        sessionObj.rvcActiveBurst = false;
        sessionObj.rvcConnecting = false;
        sessionObj.rvcReady = false;
        sessionObj.rvcWorkerReady = false;
        sessionObj.rvcPendingChunks = [];
        if (sessionObj.rvcWs) {
          const oldWs = sessionObj.rvcWs;
          sessionObj.rvcWs = null;
          try {
            oldWs.close();
          } catch {
            // ignore
          }
        }
      };

      const triggerRvcFailClosed = (reason: string) => {
        if (sessionObj.rvcConversionFailed) return;
        sessionObj.rvcConversionFailed = true;
        closeRvcStream();
        const stream = twilioLiveStreams.get(sessionObj.callSid);
        if (stream?.bidirectional) {
          stream.pacer.clear();
        }
        safeSend({
          type: 'conversion_failed',
          muted: true,
          message: reason,
        });
      };

      const ensureRvcStream = async () => {
        if (
          sessionObj.closed ||
          sessionObj.engine !== 'rvc-stream' ||
          sessionObj.rvcWs ||
          sessionObj.rvcConnecting
        ) {
          return;
        }
        sessionObj.rvcConversionFailed = false;
        sessionObj.rvcWorkerReady = false;

        const rvc = getRvcConfig();
        if (!rvc.configured) {
          triggerRvcFailClosed(
            rvc.error ||
              'Seed-VC conversion worker is not configured (SEED_VC_WS_URL). Microphone muted so your raw voice is never sent.',
          );
          return;
        }

        const voiceCheck = await resolveVerifiedVoiceForSession();
        if (!voiceCheck.ok) {
          triggerRvcFailClosed(voiceCheck.reason || 'Selected voice is unavailable.');
          return;
        }

        if (sessionObj.closed || sessionObj.engine !== 'rvc-stream') return;

        sessionObj.rvcConnecting = true;
        const rvcSocket = new WebSocket(
          rvc.wsUrl,
          rvc.apiKey ? { headers: { Authorization: `Bearer ${rvc.apiKey}` } } : undefined,
        );
        sessionObj.rvcWs = rvcSocket;
        let workerConfirmedReady = false;

        const finishBurst = () => {
          if (sessionObj.rvcBurstTimer) {
            clearTimeout(sessionObj.rvcBurstTimer);
            sessionObj.rvcBurstTimer = null;
          }
          if (sessionObj.rvcActiveBurst) {
            sessionObj.rvcActiveBurst = false;
            flushTwilioStreamTail(sessionObj.callSid);
            const pacerRemainingMs = twilioLiveStreams.get(sessionObj.callSid)?.pacer.getRemainingMs() || 0;
            if (sessionObj.mode === 'pstn') {
              markOutboundEchoGuard(sessionObj.callSid, Math.max(220, pacerRemainingMs + 220));
            }
            safeSend({
              type: 'spoken',
              text: '(Seed-VC Live Stream)',
              provider: 'self-hosted-seedvc',
              estimatedCostCents: 0,
              pacerRemainingMs,
            });
          }
        };

        rvcSocket.on('open', () => {
          if (sessionObj.closed || sessionObj.engine !== 'rvc-stream' || sessionObj.rvcWs !== rvcSocket) {
            try {
              rvcSocket.close();
            } catch {
              // ignore
            }
            return;
          }
          sessionObj.rvcConnecting = false;
          sessionObj.rvcReady = true;
          sessionObj.rvcReconnectAttempts = 0;
          if (sessionObj.rvcInitWatchdogTimer) clearTimeout(sessionObj.rvcInitWatchdogTimer);
          sessionObj.rvcInitWatchdogTimer = setTimeout(() => {
            sessionObj.rvcInitWatchdogTimer = null;
            if (
              !sessionObj.closed &&
              sessionObj.engine === 'rvc-stream' &&
              !sessionObj.rvcWorkerReady &&
              !sessionObj.rvcConversionFailed
            ) {
              triggerRvcFailClosed(
                'Seed-VC worker model warm-up timed out (15s). Microphone muted so raw voice is never sent.',
              );
            }
          }, 15_000);
          try {
            rvcSocket.send(
              JSON.stringify({
                type: 'config',
                voiceId: sessionObj.voiceId || 'default',
                referenceAudioUrl: sessionObj.rvcReferenceAudioUrl || undefined,
                inputSampleRate: 16000,
                outputFormat: 'mulaw_8000',
                chunkMs: 40,
                binaryAudio: true,
                pitchShift: sessionObj.rvcPitchShift,
                f0Condition: sessionObj.rvcF0Condition,
              }),
            );
          } catch {
            // ignore
          }
          safeSend({ type: 'rvc_connecting', engine: 'rvc-stream' });
        });

        rvcSocket.on('message', (data, isBinary) => {
          if (
            sessionObj.closed ||
            sessionObj.engine !== 'rvc-stream' ||
            sessionObj.rvcWs !== rvcSocket ||
            sessionObj.rvcConversionFailed
          ) {
            return;
          }
          if (sessionObj.rvcWatchdogTimer) {
            clearTimeout(sessionObj.rvcWatchdogTimer);
            sessionObj.rvcWatchdogTimer = null;
          }

          const emitConvertedMulaw = (mulawChunk: Buffer, delayMs?: number) => {
            if (mulawChunk.length === 0 || sessionObj.rvcConversionFailed) return;
            if (!sessionObj.rvcActiveBurst) {
              sessionObj.rvcActiveBurst = true;
              safeSend({ type: 'synthesizing', text: 'Seed-VC live converting...', delayMs });
            } else if (typeof delayMs === 'number') {
              safeSend({ type: 'conversion_metrics', delayMs });
            }
            if (sessionObj.rvcBurstTimer) clearTimeout(sessionObj.rvcBurstTimer);
            sessionObj.rvcBurstTimer = setTimeout(finishBurst, 650);
            emitMulawChunkToTargets({
              callSid: sessionObj.callSid,
              mulawChunk,
              browserWs: ws,
              sendPreviewToBrowser: sessionObj.mode === 'local-preview' || sessionObj.monitorSelf,
            });
          };

          if (isBinary) {
            const binBuf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
            // Protocol v2 binary frame: "SVC2" (4B) + Float32LE delayMs (4B) + G.711 mulaw payload
            if (
              binBuf.length > 8 &&
              binBuf[0] === 0x53 &&
              binBuf[1] === 0x56 &&
              binBuf[2] === 0x43 &&
              binBuf[3] === 0x32
            ) {
              const delayMs = Number(binBuf.readFloatLE(4).toFixed(1));
              emitConvertedMulaw(binBuf.subarray(8), delayMs);
            } else {
              emitConvertedMulaw(binBuf);
            }
            return;
          }

          try {
            const parsed = JSON.parse(data.toString()) as {
              type?: string;
              mulawBase64?: string;
              delayMs?: number;
              message?: string;
              model?: string;
            };
            if (parsed.type === 'audio_mulaw' && parsed.mulawBase64) {
              emitConvertedMulaw(Buffer.from(parsed.mulawBase64, 'base64'), parsed.delayMs);
            } else if (parsed.type === 'ready') {
              workerConfirmedReady = true;
              sessionObj.rvcWorkerReady = true;
              if (sessionObj.rvcInitWatchdogTimer) {
                clearTimeout(sessionObj.rvcInitWatchdogTimer);
                sessionObj.rvcInitWatchdogTimer = null;
              }
              while (sessionObj.rvcPendingChunks.length > 0 && rvcSocket.readyState === WebSocket.OPEN) {
                const buf = sessionObj.rvcPendingChunks.shift();
                if (buf && buf.length > 0) {
                  rvcSocket.send(buf);
                }
              }
              safeSend({ type: 'rvc_ready', engine: 'rvc-stream', model: parsed.model });
            } else if (parsed.type === 'flushed' || parsed.type === 'turn_done') {
              finishBurst();
            } else if (parsed.type === 'error' && parsed.message) {
              triggerRvcFailClosed(
                `Seed-VC conversion error: ${parsed.message}. Microphone muted so raw voice is never sent.`,
              );
            }
          } catch {
            // ignore malformed control frame
          }
        });

        rvcSocket.on('error', (err) => {
          console.warn('Seed-VC worker WS error:', err.message);
          if (sessionObj.rvcWs === rvcSocket) {
            sessionObj.rvcConnecting = false;
            sessionObj.rvcReady = false;
            sessionObj.rvcWorkerReady = false;
            if (!sessionObj.closed && sessionObj.engine === 'rvc-stream' && !workerConfirmedReady) {
              triggerRvcFailClosed(
                `Seed-VC worker connection failed (${err.message}). Microphone muted so your raw voice is never sent.`,
              );
            }
          }
        });

        rvcSocket.on('close', () => {
          if (sessionObj.rvcWs === rvcSocket) {
            sessionObj.rvcWs = null;
            sessionObj.rvcConnecting = false;
            sessionObj.rvcReady = false;
            sessionObj.rvcWorkerReady = false;
            if (sessionObj.rvcInitWatchdogTimer) {
              clearTimeout(sessionObj.rvcInitWatchdogTimer);
              sessionObj.rvcInitWatchdogTimer = null;
            }
            finishBurst();
            if (!sessionObj.closed && sessionObj.engine === 'rvc-stream' && !sessionObj.rvcConversionFailed) {
              if (workerConfirmedReady && sessionObj.rvcReconnectAttempts < 1) {
                sessionObj.rvcReconnectAttempts += 1;
                safeSend({
                  type: 'engine_notice',
                  message: 'Seed-VC worker socket dropped; reconnecting (mic buffered, raw voice blocked)...',
                });
                sessionObj.rvcReconnectTimer = setTimeout(() => {
                  sessionObj.rvcReconnectTimer = null;
                  void ensureRvcStream();
                }, 300);
                return;
              }
              triggerRvcFailClosed(
                'Seed-VC conversion worker disconnected mid-call. Microphone muted so your raw voice is never sent.',
              );
            }
          }
        });
      };

      if (sessionObj.engine !== 'agent-autonomous' && sessionObj.engine !== 'direct-passthrough') {
        await syncActiveClonedVoiceFromDb();
      }

      safeSend({
        type: 'ready',
        engine: sessionObj.engine,
        deepgramConfigured: Boolean(getDeepgramApiKey()),
        assemblyaiConfigured: Boolean(getAssemblyAiApiKey()),
        sttProvider: sessionObj.sttProvider,
        voiceProvider: sessionObj.voiceProvider,
        voiceId: sessionObj.voiceId,
        speechToSpeechAvailable: Boolean(process.env.ELEVENLABS_API_KEY),
        rvcConfigured: getRvcConfig().configured,
        seedVcConfigured: getRvcConfig().configured,
        binaryPcmSupported: true,
        twilioStreamConnected: Boolean(
          twilioLiveStreams.get(callSid) || liveCallStore.get(callSid)?.twimlStarted,
        ),
      });

      if (sessionObj.engine === 'streaming-stt-tts') {
        ensureLiveStt();
      } else if (sessionObj.engine === 'rvc-stream') {
        void ensureRvcStream();
      }

      let directLoopbackAccum: Buffer = Buffer.alloc(0);

      const handlePcm16Frame = (pcmBuf: Buffer, kind: 'mic_pcm16' | 'rvc_pcm16') => {
        if (pcmBuf.length === 0) return;
        if (sessionObj.engine === 'direct-passthrough') {
          // Normal direct voice call: clean 2:1 anti-aliased 16kHz PCM16 -> 8kHz u-law passthrough
          const mulaw = wavOrPcmToMulaw8k(pcmBuf, 16000);
          if (mulaw.length > 0) {
            if (sessionObj.mode === 'pstn') {
              const stream = twilioLiveStreams.get(sessionObj.callSid);
              if (stream && stream.bidirectional && stream.ws.readyState === stream.ws.OPEN) {
                stream.pacer.enqueueDirect(mulaw);
              }
            } else if (sessionObj.monitorSelf) {
              // Batch into smooth 80ms (640-byte) packets for Audio Test loopback so WebAudio never stutters on tiny 32ms chunks
              directLoopbackAccum =
                directLoopbackAccum.length === 0 ? mulaw : Buffer.concat([directLoopbackAccum, mulaw]);
              if (directLoopbackAccum.length >= 640) {
                const outChunk = directLoopbackAccum.subarray(0, 640);
                directLoopbackAccum = directLoopbackAccum.subarray(640);
                safeSend({
                  type: 'preview_audio',
                  mulawBase64: outChunk.toString('base64'),
                });
              }
            } else if (directLoopbackAccum.length > 0) {
              directLoopbackAccum = Buffer.alloc(0);
            }
          }
          return;
        }
        if (sessionObj.engine === 'agent-autonomous') {
          // On a live PSTN autonomous AI Agent call, the operator never speaks — ignore any browser mic frames.
          // In local-preview Audio Test, feed PCM16 directly to the dedicated autonomous agent bridge.
          if (sessionObj.mode === 'local-preview' && sessionObj.localAgentBridge) {
            sessionObj.localAgentBridge.feedCallerPcm16k(pcmBuf);
          }
          return;
        }
        const frameRms = computePcm16Rms(pcmBuf);
        const isKeepClockSilence = frameRms < 0.0005;
        if (!isKeepClockSilence) {
          sessionObj.lastMicAudioAt = Date.now();
        }

        if (kind === 'rvc_pcm16' && sessionObj.engine === 'rvc-stream') {
          if (sessionObj.rvcConversionFailed) return;
          if (!sessionObj.rvcWs && !sessionObj.rvcConnecting) {
            void ensureRvcStream();
          }
          if (sessionObj.rvcConversionFailed) return;
          if (
            sessionObj.rvcWorkerReady &&
            !sessionObj.rvcWatchdogTimer &&
            frameRms >= 0.008
          ) {
            sessionObj.rvcWatchdogTimer = setTimeout(() => {
              sessionObj.rvcWatchdogTimer = null;
              if (
                !sessionObj.closed &&
                sessionObj.engine === 'rvc-stream' &&
                !sessionObj.rvcConversionFailed
              ) {
                triggerRvcFailClosed(
                  'Seed-VC worker timed out before returning converted audio. Microphone muted so raw voice is never sent.',
                );
              }
            }, 4500);
          }
          if (sessionObj.rvcWs && sessionObj.rvcWs.readyState === WebSocket.OPEN && sessionObj.rvcWorkerReady) {
            sessionObj.rvcWs.send(pcmBuf);
          } else if (getRvcConfig().configured) {
            sessionObj.rvcPendingChunks.push(pcmBuf);
            if (sessionObj.rvcPendingChunks.length > 60) {
              sessionObj.rvcPendingChunks.shift();
            }
          }
          return;
        }

        if (kind === 'mic_pcm16' && sessionObj.engine === 'streaming-stt-tts') {
          if (usingAssemblyAiStt() || usingDeepgramStt()) {
            const activeIsAai = usingAssemblyAiStt();
            if (
              !isKeepClockSilence &&
              frameRms >= 0.006 &&
              (sessionObj.dgFinalizePending || sessionObj.dgFinalWaitTimer)
            ) {
              const pendingCombined =
                sessionObj.dgFinalBuffer.trim() && sanitizeTranscriptPhrase(sessionObj.latestInterimText)
                  ? mergeTranscriptChunk(
                      sessionObj.dgFinalBuffer.trim(),
                      sanitizeTranscriptPhrase(sessionObj.latestInterimText),
                    )
                  : sessionObj.dgFinalBuffer.trim() || sanitizeTranscriptPhrase(sessionObj.latestInterimText);
              if (sessionObj.dgFinalWaitTimer) {
                clearTimeout(sessionObj.dgFinalWaitTimer);
                sessionObj.dgFinalWaitTimer = null;
              }
              sessionObj.dgFinalizePending = false;
              sessionObj.dgTurnLastTranscript = '';
              if (pendingCombined) {
                const norm = normalizeTranscriptWords(pendingCombined);
                if (norm) {
                  sessionObj.dgWaitSpokenWords = norm.split(' ').filter(Boolean);
                  sessionObj.dgWaitSpokenAt = Date.now();
                  if (!activeIsAai && sessionObj.dgTier === 'flux') {
                    sessionObj.dgTurnConsumedNorm = normalizeTranscriptWords(
                      sessionObj.dgTurnConsumedNorm
                        ? `${sessionObj.dgTurnConsumedNorm} ${norm}`
                        : norm,
                    );
                  }
                }
                sessionObj.dgFinalBuffer = pendingCombined;
                flushDeepgramBuffer(false, null);
              }
            }
            if (activeIsAai) {
              if (!sessionObj.aaiWs && !sessionObj.aaiConnecting && !sessionObj.aaiReconnectTimer) {
                ensureAssemblyAiLiveStt();
              }
            } else if (!sessionObj.dgWs && !sessionObj.dgConnecting && !sessionObj.dgReconnectTimer) {
              ensureDeepgramLiveStt();
            }
            if (!isKeepClockSilence) {
              sessionObj.dgAudioSinceFlush = true;
            }
            const activeSttWs = activeIsAai ? sessionObj.aaiWs : sessionObj.dgWs;
            if (activeSttWs && activeSttWs.readyState === WebSocket.OPEN) {
              dgOutBuf = dgOutBuf.length === 0 ? pcmBuf : Buffer.concat([dgOutBuf, pcmBuf]);
              while (dgOutBuf.length >= DG_FLUX_CHUNK_BYTES) {
                const packet = dgOutBuf.subarray(0, DG_FLUX_CHUNK_BYTES);
                dgOutBuf = dgOutBuf.subarray(DG_FLUX_CHUNK_BYTES);
                activeSttWs.send(packet);
                sessionObj.dgLastAudioSentAt = Date.now();
              }
            } else {
              sessionObj.dgPendingPcmQueue.push(pcmBuf);
              if (sessionObj.dgPendingPcmQueue.length > 120) {
                sessionObj.dgPendingPcmQueue.shift();
              }
            }
            return;
          }

          if (!isKeepClockSilence && frameRms >= 0.0012 && (sessionObj.pendingTurnReset || sessionObj.turnSpokenLocked)) {
            if (
              sessionObj.turnSpokenLocked ||
              sessionObj.turnSpokenNorm ||
              Date.now() - sessionObj.turnEndedAt >= 200
            ) {
              if (sessionObj.pendingTextBuffer.trim() || sessionObj.latestInterimText.trim()) {
                void flushTranscriptToVoice();
              }
              rotateGeminiLiveStt();
            } else {
              sessionObj.pendingTurnReset = false;
              if (sessionObj.turnResetTimer) {
                clearTimeout(sessionObj.turnResetTimer);
                sessionObj.turnResetTimer = null;
              }
            }
          }

          sessionObj.pendingRawPcmChunks.push(pcmBuf);
          sessionObj.pendingRawPcmBytes += pcmBuf.length;
          while (sessionObj.pendingRawPcmBytes > 384_000 && sessionObj.pendingRawPcmChunks.length > 1) {
            const dropped = sessionObj.pendingRawPcmChunks.shift();
            if (dropped) sessionObj.pendingRawPcmBytes -= dropped.length;
          }
          if (
            !sessionObj.geminiSttFailed &&
            !sessionObj.geminiSession &&
            sessionObj.connectingGeneration !== sessionObj.sttGeneration
          ) {
            void ensureGeminiLiveStt();
          }
          const pcm16Base64 = pcmBuf.toString('base64');
          if (sessionObj.geminiSession) {
            sessionObj.turnAudioSent = true;
            sessionObj.seenTurnCompleteSinceAudio = false;
            sessionObj.geminiSession.sendRealtimeInput({
              audio: { data: pcm16Base64, mimeType: 'audio/pcm;rate=16000' },
            });
          } else {
            sessionObj.pendingPcmQueue.push(pcm16Base64);
            if (sessionObj.pendingPcmQueue.length > 120) {
              sessionObj.pendingPcmQueue.shift();
            }
          }
        }
      };

      ws.on('message', async (rawData, isBinary) => {
        try {
          if (isBinary) {
            const binBuf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData as ArrayBuffer);
            if (binBuf.length > 1) {
              const tag = binBuf[0];
              const pcmPayload = binBuf.subarray(1);
              if (tag === 0x01) {
                handlePcm16Frame(pcmPayload, 'mic_pcm16');
              } else if (tag === 0x02) {
                handlePcm16Frame(pcmPayload, 'rvc_pcm16');
              }
            }
            return;
          }

          const msg = JSON.parse(rawData.toString()) as {
            type?: string;
            engine?: 'streaming-stt-tts' | 'speech-to-speech' | 'rvc-stream' | 'agent-autonomous' | 'direct-passthrough';
            voiceProvider?: string;
            voiceId?: string;
            stylePrompt?: string;
            baseVoiceName?: string;
            monitorSelf?: boolean;
            echoGuardEnabled?: boolean;
            s2sNoiseIsolation?: boolean;
            removeBackgroundNoise?: boolean;
            utteranceId?: string;
            isManual?: boolean;
            pitchShift?: number;
            f0Condition?: boolean;
            keyterms?: string[];
            sttLanguage?: string;
            sttProvider?: 'deepgram' | 'assemblyai';
            active?: boolean;
            pcm16Base64?: string;
            wavBase64?: string;
            text?: string;
            micControlMode?: 'auto' | 'ptt';
            agentConfig?: unknown;
            playing?: boolean;
            tailMs?: number;
          };

          if (msg.type === 'agent_takeover') {
            // Strictly detach AI Voice Agent bridge so human operator can speak directly on the call
            if (sessionObj.callSid && sessionObj.callSid !== 'local') {
              closeLiveCallAgentBridge(sessionObj.callSid);
            }
            sessionObj.localAgentBridge?.close();
            sessionObj.localAgentBridge = null;
            sessionObj.agentConfig = null;
            sessionObj.engine = 'direct-passthrough';
            safeSend({ type: 'agent_takeover_ack' });
            return;
          }

          if (msg.type === 'mic_activity') {
            sessionObj.userMicSpeaking = Boolean(msg.active);
            if (msg.active) {
              sessionObj.lastMicAudioAt = Date.now();
            }
            return;
          }

          if (msg.type === 'clear_mic_buffer') {
            sessionObj.userMicSpeaking = false;
            sessionObj.dgFinalBuffer = '';
            sessionObj.latestInterimText = '';
            sessionObj.dgPendingPcmQueue = [];
            dgOutBuf = Buffer.alloc(0);
            sessionObj.dgFluxTurnActive = false;
            sessionObj.aaiTurnActive = false;
            sessionObj.dgTurnConsumedNorm = '';
            sessionObj.dgTurnLastTranscript = '';
            sessionObj.dgFinalizePending = false;
            sessionObj.dgAudioSinceFlush = false;
            sessionObj.pendingTextBuffer = '';
            sessionObj.pendingPcmQueue = [];
            clearRawPcmBuffer();
            if (sessionObj.dgFlushTimer) {
              clearTimeout(sessionObj.dgFlushTimer);
              sessionObj.dgFlushTimer = null;
            }
            if (sessionObj.dgFinalWaitTimer) {
              clearTimeout(sessionObj.dgFinalWaitTimer);
              sessionObj.dgFinalWaitTimer = null;
            }
            if (sessionObj.flushTimer) {
              clearTimeout(sessionObj.flushTimer);
              sessionObj.flushTimer = null;
            }
            if (sessionObj.finalWaitTimer) {
              clearTimeout(sessionObj.finalWaitTimer);
              sessionObj.finalWaitTimer = null;
            }
            safeSend({ type: 'interim_transcript', text: '' });
            return;
          }

          if (msg.type === 'config') {
            const incomingVoiceId = typeof msg.voiceId === 'string' ? msg.voiceId.trim() : '';
            const incomingVoiceProvider =
              typeof msg.voiceProvider === 'string' ? msg.voiceProvider.trim() : '';
            const voiceIdChanged = Boolean(incomingVoiceId) && incomingVoiceId !== sessionObj.voiceId;
            if (
              incomingVoiceProvider &&
              (incomingVoiceProvider !== 'gemini-voice-design' || !sessionObj.voiceId)
            ) {
              sessionObj.voiceProvider = incomingVoiceProvider;
            }
            if (incomingVoiceId) {
              sessionObj.voiceId = incomingVoiceId;
            }
            if (typeof msg.stylePrompt === 'string' && msg.stylePrompt.trim()) {
              sessionObj.stylePrompt = msg.stylePrompt;
            }
            if (msg.baseVoiceName) sessionObj.baseVoiceName = msg.baseVoiceName;
            if (typeof msg.monitorSelf === 'boolean') sessionObj.monitorSelf = msg.monitorSelf;
            if (typeof msg.echoGuardEnabled === 'boolean') sessionObj.echoGuardEnabled = msg.echoGuardEnabled;
            if (msg.agentConfig !== undefined) {
              const parsedAgent = sanitizeAgentRuntimeConfig(msg.agentConfig);
              const prevId = sessionObj.agentConfig?.id || '';
              sessionObj.agentConfig = parsedAgent;
              if (parsedAgent) {
                if (parsedAgent.id !== prevId || sessionObj.agentHistory.length === 0) {
                  sessionObj.agentHistory = parsedAgent.greeting
                    ? [{ from: 'agent', text: parsedAgent.greeting }]
                    : [];
                }
                if (sessionObj.mode === 'pstn' && sessionObj.callSid && sessionObj.callSid !== 'local') {
                  if (!activeCallAgentBridges.has(sessionObj.callSid)) {
                    const bridge = attachLiveCallAgentBridge(sessionObj.callSid, parsedAgent);
                    if (bridge && twilioLiveStreams.has(sessionObj.callSid)) {
                      bridge.onStreamStarted(0);
                    }
                  }
                } else if (sessionObj.mode === 'local-preview' && sessionObj.engine === 'agent-autonomous') {
                  if (!sessionObj.localAgentBridge || prevId !== parsedAgent.id) {
                    sessionObj.localAgentBridge?.close();
                    sessionObj.localAgentBridge = createLiveCallAgentBridge(
                      sessionObj.callSid || 'local',
                      parsedAgent,
                      {
                        mode: 'local-preview',
                        directBrowserWs: ws,
                        openImmediately: true,
                      },
                    );
                  }
                }
              } else {
                sessionObj.agentHistory = [];
                sessionObj.localAgentBridge?.close();
                sessionObj.localAgentBridge = null;
              }
            }
            if (typeof msg.s2sNoiseIsolation === 'boolean') {
              sessionObj.s2sNoiseIsolation = msg.s2sNoiseIsolation;
            }
            if (typeof msg.pitchShift === 'number' && Number.isFinite(msg.pitchShift)) {
              sessionObj.rvcPitchShift = Math.max(-12, Math.min(12, Math.round(msg.pitchShift)));
            }
            if (typeof msg.f0Condition === 'boolean') {
              sessionObj.rvcF0Condition = msg.f0Condition;
            }
            let sttProviderChanged = false;
            if (msg.sttProvider === 'deepgram' || msg.sttProvider === 'assemblyai') {
              if (msg.sttProvider !== sessionObj.sttProvider) {
                sessionObj.sttProvider = msg.sttProvider;
                sttProviderChanged = true;
              }
            }
            let sttLangChanged = false;
            if (typeof msg.sttLanguage === 'string' && msg.sttLanguage.trim()) {
              const nextLang = msg.sttLanguage.trim().slice(0, 16);
              if (nextLang !== sessionObj.dgLanguage) {
                sessionObj.dgLanguage = nextLang;
                sttLangChanged = true;
              }
            }
            let pttModeChanged = false;
            if (msg.micControlMode === 'ptt' || msg.micControlMode === 'auto') {
              const nextPtt = msg.micControlMode === 'ptt';
              if (nextPtt !== sessionObj.dgPttMode) {
                sessionObj.dgPttMode = nextPtt;
                pttModeChanged = true;
              }
            }
            let keytermsChanged = false;
            if (Array.isArray(msg.keyterms)) {
              const seenTerms = new Set<string>();
              const sanitizedTerms: string[] = [];
              let estTokens = 0;
              for (const rawTerm of msg.keyterms) {
                if (typeof rawTerm !== 'string') continue;
                const clean = rawTerm
                  .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
                  .replace(/\s+/g, ' ')
                  .trim();
                const lower = clean.toLowerCase();
                if (clean.length < 2 || clean.length > 48 || seenTerms.has(lower)) continue;
                const words = clean.split(/[\s'-]+/).filter(Boolean).length;
                const tokenCost = Math.max(1, Math.ceil(words * 1.45) + 1);
                if (estTokens + tokenCost > 440 || sanitizedTerms.length >= 100) break;
                seenTerms.add(lower);
                sanitizedTerms.push(clean);
                estTokens += tokenCost;
              }
              keytermsChanged =
                sanitizedTerms.length !== sessionObj.dgKeyterms.length ||
                sanitizedTerms.some((t, idx) => t !== sessionObj.dgKeyterms[idx]);
              sessionObj.dgKeyterms = sanitizedTerms;
              if (
                keytermsChanged &&
                !sttLangChanged &&
                !sttProviderChanged &&
                sessionObj.engine === 'streaming-stt-tts' &&
                sessionObj.dgWs?.readyState === WebSocket.OPEN &&
                sessionObj.dgTier === 'flux'
              ) {
                try {
                  sessionObj.dgWs.send(
                    JSON.stringify({ type: 'Configure', keyterms: sessionObj.dgKeyterms }),
                  );
                } catch {
                  // ignore dynamic configure error
                }
              }
            }
            if (sessionObj.engine === 'streaming-stt-tts' && sttProviderChanged) {
              if (sessionObj.sttProvider === 'assemblyai' && !getAssemblyAiApiKey()) {
                safeSend({
                  type: 'engine_notice',
                  message: 'ASSEMBLYAI_API_KEY is not set in Secrets yet. Staying on Deepgram Nova-3.',
                });
              }
              sessionObj.dgDisabled = false;
              sessionObj.dgFatalError = false;
              sessionObj.aaiDisabled = false;
              sessionObj.aaiFatalError = false;
              sessionObj.dgModelIndex = 0;
              sessionObj.aaiModelIndex = 0;
              closeAssemblyAiLiveStt();
              closeDeepgramLiveStt();
              ensureLiveStt();
            } else if (
              usingAssemblyAiStt() &&
              (pttModeChanged || (keytermsChanged && sessionObj.aaiWs?.readyState === WebSocket.OPEN)) &&
              sessionObj.engine === 'streaming-stt-tts'
            ) {
              sessionObj.aaiModelIndex = 0;
              closeAssemblyAiLiveStt();
              ensureAssemblyAiLiveStt();
            } else if (
              (sttLangChanged ||
                pttModeChanged ||
                (keytermsChanged &&
                  sessionObj.dgTier !== 'flux' &&
                  sessionObj.dgWs?.readyState === WebSocket.OPEN)) &&
              sessionObj.engine === 'streaming-stt-tts' &&
              usingDeepgramStt()
            ) {
              sessionObj.dgModelIndex = 0;
              closeDeepgramLiveStt();
              ensureDeepgramLiveStt();
            }
            if (sttProviderChanged || sttLangChanged || keytermsChanged) {
              safeSend({
                type: 'stt_reconfigured',
                sttProvider: sessionObj.sttProvider,
                sttLanguage: sessionObj.dgLanguage,
                keytermCount: sessionObj.dgKeyterms.length,
              });
            }
            if (sessionObj.voiceProvider === 'cartesia' && sessionObj.cartesiaBridge) {
              sessionObj.cartesiaBridge.warmUp();
            } else if (
              sessionObj.voiceProvider === 'elevenlabs' &&
              sessionObj.voiceId &&
              sessionObj.elevenLabsBridge
            ) {
              sessionObj.elevenLabsBridge.warmUp(sessionObj.voiceId);
            } else if (
              sessionObj.deepgramAuraBridge &&
              (Date.now() < geminiTtsCooldownUntil || !process.env.GEMINI_API_KEY)
            ) {
              sessionObj.deepgramAuraBridge.warmUp(mapBaseVoiceToDeepgramAura(sessionObj.baseVoiceName).primary);
            }
            if (msg.engine && msg.engine !== sessionObj.engine) {
              sessionObj.engine = msg.engine;
              sessionObj.sentNotice = false;
              sessionObj.rvcConversionFailed = false;
              if (msg.engine === 'streaming-stt-tts') {
                closeRvcStream();
                ensureLiveStt();
              } else if (msg.engine === 'rvc-stream') {
                closeLiveStt();
                void ensureRvcStream();
              } else {
                closeLiveStt();
                closeRvcStream();
              }
            } else if (
              (voiceIdChanged || typeof msg.pitchShift === 'number' || typeof msg.f0Condition === 'boolean') &&
              sessionObj.engine === 'rvc-stream'
            ) {
              const voiceCheck = await resolveVerifiedVoiceForSession();
              if (!voiceCheck.ok) {
                triggerRvcFailClosed(voiceCheck.reason || 'Selected voice is unavailable.');
                return;
              }
              if (sessionObj.rvcWs?.readyState === WebSocket.OPEN) {
                sessionObj.rvcWorkerReady = false;
                sessionObj.rvcWs.send(
                  JSON.stringify({
                    type: 'config',
                    voiceId: sessionObj.voiceId || 'default',
                    referenceAudioUrl: sessionObj.rvcReferenceAudioUrl || undefined,
                    inputSampleRate: 16000,
                    outputFormat: 'mulaw_8000',
                    chunkMs: 40,
                    binaryAudio: true,
                    pitchShift: sessionObj.rvcPitchShift,
                    f0Condition: sessionObj.rvcF0Condition,
                  }),
                );
              } else {
                void ensureRvcStream();
              }
            }
            return;
          }

          if (msg.type === 'switch_engine' && msg.engine) {
            const prevEngine = sessionObj.engine;
            sessionObj.engine = msg.engine;
            sessionObj.sentNotice = false;
            sessionObj.rvcConversionFailed = false;
            sessionObj.s2sGeneration += 1;
            sessionObj.s2sPlaybackEndAt = 0;
            sessionObj.s2sRecentHashes = [];
            if (prevEngine === 'speech-to-speech' && msg.engine !== 'speech-to-speech') {
              sessionObj.activeTtsAbort?.abort();
              sessionObj.activeTtsAbort = null;
            }
            if (msg.engine === 'streaming-stt-tts') {
              closeRvcStream();
              ensureLiveStt();
            } else if (msg.engine === 'rvc-stream') {
              closeLiveStt();
              void ensureRvcStream();
            } else {
              closeLiveStt();
              closeRvcStream();
            }
            safeSend({ type: 'engine_switched', engine: sessionObj.engine });
            return;
          }

          if (msg.type === 'barge_in') {
            sessionObj.synthesisEpoch += 1;
            sessionObj.s2sGeneration += 1;
            sessionObj.s2sPlaybackEndAt = 0;
            sessionObj.s2sRecentHashes = [];
            sessionObj.ttsInFlightCount = 0;
            sessionObj.outboundEchoGuardUntil = 0;
            sessionObj.cartesiaBridge?.cancelActiveContext();
            sessionObj.elevenLabsBridge?.cancelActive();
            sessionObj.deepgramAuraBridge?.cancelActive();
            sessionObj.activeTtsAbort?.abort();
            sessionObj.activeTtsAbort = null;
            sessionObj.rvcPendingChunks = [];
            if (sessionObj.rvcWs && sessionObj.rvcWs.readyState === WebSocket.OPEN) {
              sessionObj.rvcWs.send(JSON.stringify({ type: 'barge_in' }));
            }
            const twilioStream = twilioLiveStreams.get(sessionObj.callSid);
            const bargeLaml = getLamlCallConfig(sessionObj.callSid);
            const bargeRec = liveCallStore.get(sessionObj.callSid);
            if (twilioStream?.bidirectional) {
              twilioStream.pacer.clear();
            } else if (
              bargeLaml &&
              (bargeRec?.provider === 'twilio' ||
                bargeRec?.provider === 'signalwire' ||
                sessionObj.callSid.startsWith('CA')) &&
              sessionObj.baseUrl
            ) {
              const carrierQs = bargeLaml.provider === 'signalwire' ? '?carrier=signalwire' : '';
              void fetch(
                `${bargeLaml.accountsBaseUrl}/Calls/${encodeURIComponent(sessionObj.callSid)}.json`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: bargeLaml.authHeader,
                    'Content-Type': 'application/x-www-form-urlencoded',
                  },
                  body: new URLSearchParams({
                    Url: `${sessionObj.baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(sessionObj.callSid)}${carrierQs}`,
                    Method: 'POST',
                  }),
                },
              ).catch(() => {});
            } else if (
              isPstnCallId(sessionObj.callSid) &&
              (bargeRec?.provider === 'telnyx' || (!bargeRec && !bargeLaml)) &&
              process.env.TELNYX_API_KEY
            ) {
              void fetch(
                `https://api.telnyx.com/v2/calls/${encodeURIComponent(sessionObj.callSid)}/actions/playback_stop`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({}),
                },
              ).catch(() => {});
            }
            safeSend({ type: 'barge_in_ack' });
            return;
          }

          if (msg.type === 'send_dtmf' && msg.text) {
            const resDtmf = await sendDtmfToLiveCall({
              providerCallId: sessionObj.callSid,
              digits: msg.text,
              baseUrl: sessionObj.baseUrl,
            });
            safeSend({ type: 'dtmf_sent', digits: resDtmf.digits, queued: Boolean(resDtmf.queued) });
            if (resDtmf.notice) {
              safeSend({ type: 'engine_notice', message: resDtmf.notice });
            }
            return;
          }

          if (msg.type === 'flush_phrase') {
            if (msg.text) {
              await flushTranscriptToVoice(msg.text, { manualTyped: true });
              return;
            }
            if (
              sessionObj.engine === 'streaming-stt-tts' &&
              (usingAssemblyAiStt() || usingDeepgramStt())
            ) {
              const activeIsAai = usingAssemblyAiStt();
              if (sessionObj.dgFlushTimer) {
                clearTimeout(sessionObj.dgFlushTimer);
                sessionObj.dgFlushTimer = null;
              }
              const finalizedReady = Boolean(sessionObj.dgFinalBuffer.trim());
              const hasInterim = Boolean(sessionObj.latestInterimText.trim());
              const activeTurnOpen = activeIsAai ? sessionObj.aaiTurnActive : sessionObj.dgFluxTurnActive;
              if (
                !sessionObj.dgAudioSinceFlush &&
                !finalizedReady &&
                !hasInterim &&
                !activeTurnOpen
              ) {
                sessionObj.cartesiaBridge?.finishActiveContext();
                flushTwilioStreamTail(sessionObj.callSid);
                return;
              }
              if (
                finalizedReady &&
                !hasInterim &&
                !activeTurnOpen &&
                !sessionObj.dgAudioSinceFlush
              ) {
                flushDeepgramBuffer(false);
                return;
              }
              sessionObj.dgFinalizePending = true;
              const hadAudio = sessionObj.dgAudioSinceFlush;
              sessionObj.dgAudioSinceFlush = false;
              const activeSttWs = activeIsAai ? sessionObj.aaiWs : sessionObj.dgWs;
              if (activeSttWs && activeSttWs.readyState === WebSocket.OPEN) {
                try {
                  // Flush any remaining sub-80ms PCM bytes first so the final syllable is never clipped
                  if (dgOutBuf.length > 0) {
                    activeSttWs.send(dgOutBuf);
                    dgOutBuf = Buffer.alloc(0);
                    sessionObj.dgLastAudioSentAt = Date.now();
                  }
                  if (activeIsAai) {
                    activeSttWs.send(JSON.stringify({ type: 'ForceEndpoint' }));
                  } else if (sessionObj.dgTier === 'flux') {
                    if (sessionObj.dgFluxTurnActive || finalizedReady || hasInterim || hadAudio) {
                      activeSttWs.send(JSON.stringify({ type: 'ForceEndTurn' }));
                    }
                  } else {
                    activeSttWs.send(JSON.stringify({ type: 'Finalize' }));
                  }
                } catch {
                  // ignore
                }
              }
              if (sessionObj.dgFinalWaitTimer) clearTimeout(sessionObj.dgFinalWaitTimer);
              sessionObj.dgFinalWaitTimer = setTimeout(() => {
                sessionObj.dgFinalWaitTimer = null;
                sessionObj.dgFinalizePending = false;
                const finalizedPart = sessionObj.dgFinalBuffer.trim();
                const interimPart = sanitizeTranscriptPhrase(sessionObj.latestInterimText);
                const fallbackText =
                  finalizedPart && interimPart
                    ? mergeTranscriptChunk(finalizedPart, interimPart)
                    : finalizedPart || interimPart;
                sessionObj.dgFinalBuffer = '';
                sessionObj.latestInterimText = '';
                sessionObj.dgTurnLastTranscript = '';
                sessionObj.dgEagerWarmSent = false;
                clearRawPcmBuffer();
                if (fallbackText) {
                  const norm = normalizeTranscriptWords(fallbackText);
                  if (
                    norm &&
                    norm === sessionObj.lastDeepgramSpokenNorm &&
                    Date.now() - sessionObj.lastDeepgramSpokenAt < 900
                  ) {
                    sessionObj.cartesiaBridge?.finishActiveContext();
                    flushTwilioStreamTail(sessionObj.callSid);
                    safeSend({ type: 'interim_transcript', text: '' });
                    return;
                  }
                  if (norm) {
                    sessionObj.lastDeepgramSpokenNorm = norm;
                    sessionObj.lastDeepgramSpokenAt = Date.now();
                    sessionObj.dgWaitSpokenWords = norm.split(' ').filter(Boolean);
                    sessionObj.dgWaitSpokenAt = Date.now();
                    // Track spoken words in dgTurnConsumedNorm instead of blacklisting turn_index,
                    // so Turn 2+ is NEVER dropped if Flux kept the turn open after PTT/silence.
                    if (sessionObj.dgTier === 'flux') {
                      sessionObj.dgTurnConsumedNorm = normalizeTranscriptWords(
                        sessionObj.dgTurnConsumedNorm
                          ? `${sessionObj.dgTurnConsumedNorm} ${norm}`
                          : norm,
                      );
                    }
                  }
                  void flushTranscriptToVoice(fallbackText, { continueTurn: false });
                } else {
                  sessionObj.cartesiaBridge?.finishActiveContext();
                  flushTwilioStreamTail(sessionObj.callSid);
                  safeSend({ type: 'interim_transcript', text: '' });
                }
              }, sessionObj.dgTier === 'flux' ? 300 : 550);
              return;
            }

            const hadTurnAudio = sessionObj.turnAudioSent || Boolean(sessionObj.turnSpokenNorm);
            const alreadyComplete = sessionObj.seenTurnCompleteSinceAudio;
            const activeGemini = sessionObj.geminiSession;
            sessionObj.turnAudioSent = false;

            const hasFinalizedText = Boolean(sessionObj.pendingTextBuffer.trim());
            const hasPendingInterim = Boolean(sessionObj.latestInterimText.trim());
            const hasTerminalPunct = /[.!?]$/.test(sessionObj.pendingTextBuffer.trim());

            if (
              sessionObj.engine === 'streaming-stt-tts' &&
              activeGemini &&
              hadTurnAudio &&
              !alreadyComplete &&
              (!hasFinalizedText || hasPendingInterim || !hasTerminalPunct)
            ) {
              try {
                activeGemini.sendRealtimeInput({ audioStreamEnd: true });
              } catch {
                // ignore
              }
              sessionObj.pendingTurnReset = true;
              sessionObj.turnEndedAt = Date.now();
              if (sessionObj.flushTimer) {
                clearTimeout(sessionObj.flushTimer);
                sessionObj.flushTimer = null;
              }
              if (sessionObj.finalWaitTimer) clearTimeout(sessionObj.finalWaitTimer);
              sessionObj.finalWaitTimer = setTimeout(() => {
                sessionObj.finalWaitTimer = null;
                void flushTranscriptToVoice();
              }, 160);
              if (sessionObj.turnResetTimer) clearTimeout(sessionObj.turnResetTimer);
              sessionObj.turnResetTimer = setTimeout(() => {
                if (sessionObj.pendingTurnReset && !sessionObj.turnAudioSent) {
                  rotateGeminiLiveStt();
                }
              }, 550);
              return;
            }

            const willResetTurn =
              sessionObj.engine === 'streaming-stt-tts' && Boolean(activeGemini) && hadTurnAudio;
            if (willResetTurn && !alreadyComplete) {
              sessionObj.pendingTurnReset = true;
              sessionObj.turnEndedAt = Date.now();
            }

            const flushPromise = flushTranscriptToVoice();

            if (willResetTurn && activeGemini) {
              if (alreadyComplete) {
                rotateGeminiLiveStt();
              } else {
                try {
                  activeGemini.sendRealtimeInput({ audioStreamEnd: true });
                } catch {
                  // ignore
                }
                if (sessionObj.turnResetTimer) clearTimeout(sessionObj.turnResetTimer);
                sessionObj.turnResetTimer = setTimeout(() => {
                  if (sessionObj.pendingTurnReset && !sessionObj.turnAudioSent) {
                    rotateGeminiLiveStt();
                  }
                }, 550);
              }
            }
            await flushPromise;
            return;
          }

          if (msg.type === 'agent_playback_state') {
            const targetBridge =
              sessionObj.mode === 'pstn'
                ? activeCallAgentBridges.get(sessionObj.callSid)
                : sessionObj.localAgentBridge;
            targetBridge?.setBrowserPlaybackActive(
              Boolean(msg.playing),
              typeof msg.tailMs === 'number' ? msg.tailMs : 0,
            );
            return;
          }

          if (msg.type === 'agent_directive' && msg.text) {
            const targetBridge =
              sessionObj.mode === 'pstn'
                ? activeCallAgentBridges.get(sessionObj.callSid)
                : sessionObj.localAgentBridge;
            targetBridge?.injectDirective(msg.text);
            return;
          }

          if (msg.type === 'agent_simulate_caller' && msg.text) {
            if (sessionObj.mode === 'local-preview' && sessionObj.localAgentBridge) {
              sessionObj.localAgentBridge.simulateCallerText(msg.text);
            }
            return;
          }

          if (msg.type === 'speak_text' && msg.text) {
            if (sessionObj.engine === 'agent-autonomous') {
              const targetBridge =
                sessionObj.mode === 'pstn'
                  ? activeCallAgentBridges.get(sessionObj.callSid)
                  : sessionObj.localAgentBridge;
              targetBridge?.injectDirective(msg.text);
              return;
            }
            await flushTranscriptToVoice(msg.text, { manualTyped: true });
            return;
          }

          if (
            msg.type === 'mic_pcm16' &&
            msg.pcm16Base64 &&
            (sessionObj.engine === 'streaming-stt-tts' ||
              sessionObj.engine === 'direct-passthrough' ||
              (sessionObj.engine === 'agent-autonomous' && sessionObj.mode === 'local-preview'))
          ) {
            handlePcm16Frame(Buffer.from(msg.pcm16Base64, 'base64'), 'mic_pcm16');
            return;
          }

          if (msg.type === 'rvc_pcm16' && msg.pcm16Base64 && sessionObj.engine === 'rvc-stream') {
            handlePcm16Frame(Buffer.from(msg.pcm16Base64, 'base64'), 'rvc_pcm16');
            return;
          }

          if (msg.type === 'rvc_flush' && sessionObj.engine === 'rvc-stream') {
            if (sessionObj.rvcConversionFailed) return;
            if (sessionObj.rvcWs && sessionObj.rvcWs.readyState === WebSocket.OPEN) {
              sessionObj.rvcWs.send(JSON.stringify({ type: 'flush' }));
            }
            flushTwilioStreamTail(sessionObj.callSid);
            return;
          }

          if (msg.type === 'rvc_soft_flush' && sessionObj.engine === 'rvc-stream') {
            if (sessionObj.rvcConversionFailed) return;
            if (sessionObj.rvcWs && sessionObj.rvcWs.readyState === WebSocket.OPEN) {
              sessionObj.rvcWs.send(JSON.stringify({ type: 'soft_flush' }));
            }
            return;
          }

          if (msg.type === 's2s_utterance' && msg.wavBase64) {
            const receivedAt = Date.now();
            sessionObj.lastMicAudioAt = receivedAt;
            const wavBuf = Buffer.from(msg.wavBase64, 'base64');
            // Require at least ~250ms of 16kHz PCM16 WAV (44-byte header + 8000 bytes) to avoid noise hallucinations
            if (wavBuf.length < 8044) {
              safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
              return;
            }

            // 1. Dedupe protocol retries / duplicate utterance IDs
            const uttId = typeof msg.utteranceId === 'string' ? msg.utteranceId.trim().slice(0, 64) : '';
            if (uttId) {
              if (sessionObj.s2sSeenUtteranceIds.has(uttId)) {
                safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
                return;
              }
              sessionObj.s2sSeenUtteranceIds.add(uttId);
              if (sessionObj.s2sSeenUtteranceIds.size > 120) {
                const oldest = sessionObj.s2sSeenUtteranceIds.values().next().value;
                if (oldest) sessionObj.s2sSeenUtteranceIds.delete(oldest);
              }
            }

            const canUseElevenS2S =
              Boolean(process.env.ELEVENLABS_API_KEY) &&
              sessionObj.voiceProvider === 'elevenlabs' &&
              Boolean(sessionObj.voiceId && !sessionObj.voiceId.startsWith('gemini-'));

            if (canUseElevenS2S) {
              const isManual = Boolean(msg.isManual);
              // Trim & validate once up front so echo-window checks use real trimmed speech duration
              const checked = analyzeAndNormalizeS2sWav(wavBuf);
              if (!checked.ok) {
                safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
                return;
              }
              const rawHash = checked.rawHash;
              // 2. Drop exact duplicate WAV buffers sent within 15s (prevents echo/retry loops repeating the same clip)
              sessionObj.s2sRecentHashes = sessionObj.s2sRecentHashes.filter((h) => receivedAt - h.at < 15_000);
              if (sessionObj.s2sRecentHashes.some((h) => h.hash === rawHash)) {
                safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
                return;
              }

              // 3. Server-side clock-skew-free playback-overlap echo gate using trimmed speech duration
              const hasSpeakerLoopbackRisk = sessionObj.mode === 'local-preview' || sessionObj.monitorSelf;
              if (
                !isManual &&
                hasSpeakerLoopbackRisk &&
                (sessionObj.ttsInFlightCount > 0 ||
                  (sessionObj.s2sPlaybackEndAt > 0 &&
                    receivedAt - checked.durationMs < sessionObj.s2sPlaybackEndAt))
              ) {
                safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
                return;
              }

              sessionObj.s2sRecentHashes.push({ hash: rawHash, at: receivedAt });
              if (sessionObj.s2sRecentHashes.length > 20) {
                sessionObj.s2sRecentHashes.shift();
              }

              // 4. Supersede any stale queued/in-flight S2S turn so new speech never stacks behind old playback
              const myGen = ++sessionObj.s2sGeneration;
              sessionObj.activeTtsAbort?.abort();
              const removeNoise =
                typeof msg.removeBackgroundNoise === 'boolean'
                  ? msg.removeBackgroundNoise
                  : sessionObj.s2sNoiseIsolation;

              const prevQueue = sessionObj.s2sQueue || Promise.resolve();
              const runS2sTurn = async () => {
                // Freshness TTL: drop clips superseded by newer speech or waiting > 4.5s
                if (sessionObj.closed || myGen !== sessionObj.s2sGeneration || Date.now() - receivedAt > 4500) {
                  safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
                  return;
                }
                const abortCtrl = new AbortController();
                sessionObj.activeTtsAbort = abortCtrl;
                sessionObj.ttsInFlightCount += 1;
                const turnStartedAt = Date.now();
                safeSend({ type: 'synthesizing', text: 'Direct speech-to-speech...' });
                try {
                  const resS2S = await streamElevenLabsSpeechToSpeech({
                    wavBuffer: wavBuf,
                    voiceId: sessionObj.voiceId,
                    callSid: sessionObj.callSid,
                    baseUrl: sessionObj.baseUrl,
                    browserWs: ws,
                    sendPreviewToBrowser: sessionObj.mode === 'local-preview' || sessionObj.monitorSelf,
                    removeBackgroundNoise: removeNoise,
                    preChecked: checked as { ok: true; wavBuffer: Buffer; durationMs: number; rms: number; rawHash: string },
                    signal: abortCtrl.signal,
                  });
                  if (resS2S.skipped || resS2S.aborted || myGen !== sessionObj.s2sGeneration) {
                    safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
                    return;
                  }
                  const pacerRemainingMs = twilioLiveStreams.get(sessionObj.callSid)?.pacer.getRemainingMs() || 0;
                  const playbackDurationMs = Math.max(0, resS2S.audioDurationMs || 0);
                  // Track server-side playout window + room/Bluetooth tail so loopback captures get ignored
                  const tailPadMs = 950;
                  sessionObj.s2sPlaybackEndAt = Math.max(
                    sessionObj.s2sPlaybackEndAt,
                    turnStartedAt + playbackDurationMs + tailPadMs,
                    Date.now() + pacerRemainingMs + tailPadMs,
                  );
                  if (sessionObj.mode === 'pstn') {
                    markOutboundEchoGuard(sessionObj.callSid, Math.max(220, pacerRemainingMs + 220));
                  }
                  safeSend({
                    type: 'spoken',
                    text: '(Direct Speech-to-Speech)',
                    provider: 'elevenlabs-s2s',
                    model: resS2S.modelId,
                    usedFallbackModel: resS2S.usedFallbackModel,
                    estimatedCostCents: resS2S.estimatedCostCents,
                    audioDurationMs: resS2S.audioDurationMs,
                    pacerRemainingMs,
                  });
                } catch (s2sErr) {
                  if (!abortCtrl.signal.aborted && myGen === sessionObj.s2sGeneration) {
                    console.warn('[ElevenLabs S2S] turn error:', s2sErr instanceof Error ? s2sErr.message : s2sErr);
                    const formatted = formatFriendlyError(s2sErr, 'Direct Speech-to-Speech failed.');
                    safeSend({ type: 'error', message: formatted.message });
                  }
                  safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
                } finally {
                  if (sessionObj.activeTtsAbort === abortCtrl) {
                    sessionObj.activeTtsAbort = null;
                  }
                  sessionObj.ttsInFlightCount = Math.max(0, sessionObj.ttsInFlightCount - 1);
                }
              };
              const nextQueue = prevQueue.then(runS2sTurn, runS2sTurn);
              sessionObj.s2sQueue = nextQueue;
              await nextQueue;
            } else {
              if (!sessionObj.sentNotice) {
                sessionObj.sentNotice = true;
                safeSend({
                  type: 'engine_notice',
                  message:
                    'Direct Speech-to-Speech uses ElevenLabs Voice Cloning (ELEVENLABS_API_KEY + clone in Voice Studio). Using your active cloned voice fallback automatically so you can still speak live.',
                });
              }
              const transcript = await transcribeAudioWithFallback('audio/wav', msg.wavBase64);
              if (transcript) {
                await flushTranscriptToVoice(transcript);
              } else {
                safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
              }
            }
          }
        } catch (err) {
          console.warn('Browser live WS message error:', err);
          const formatted = formatFriendlyError(err, 'Live audio streaming error.');
          safeSend({ type: 'error', message: formatted.message });
        }
      });

      ws.on('close', () => {
        clearInterval(browserPingTimer);
        sessionObj.closed = true;
        sessionObj.synthesisEpoch += 1;
        sessionObj.cartesiaBridge?.close();
        sessionObj.elevenLabsBridge?.close();
        sessionObj.deepgramAuraBridge?.close();
        sessionObj.localAgentBridge?.close();
        sessionObj.localAgentBridge = null;
        sessionObj.activeTtsAbort?.abort();
        sessionObj.activeTtsAbort = null;
        closeLiveStt();
        closeRvcStream();
        if (browserLiveSessions.get(callSid)?.ws === ws) {
          browserLiveSessions.delete(callSid);
        }
      });
    }
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`RelayTone server running on http://0.0.0.0:${port}`);
  });
}

startServer();
