export type SelectableTelephonyCarrier = 'telnyx' | 'twilio' | 'signalwire';
export type TelephonyProvider = SelectableTelephonyCarrier | 'plivo';
export type LiveSpeechEngine = 'streaming-stt-tts' | 'speech-to-speech' | 'rvc-stream';
export type VoiceProvider =
  | 'deepgram-aura'
  | 'fish-audio'
  | 'cartesia'
  | 'elevenlabs'
  | 'self-hosted'
  | 'gemini-voice-design';
export type BaseVoiceName = 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';
export type DeepgramAuraVoiceId =
  | 'aura-2-thalia-en'
  | 'aura-2-apollo-en'
  | 'aura-2-athena-en'
  | 'aura-2-orion-en'
  | 'aura-2-andromeda-en'
  | 'aura-2-zeus-en'
  | 'aura-2-arcas-en'
  | 'aura-2-luna-en';
export type AgentSttProvider = 'deepgram' | 'assemblyai';
export type AgentVoiceEngine = 'deepgram-aura' | 'cloned-voice';

export type BrandAccentColor =
  | 'teal'
  | 'indigo'
  | 'emerald'
  | 'blue'
  | 'violet'
  | 'rose'
  | 'amber'
  | 'slate';

export interface PublicPortalBranding {
  matched: boolean;
  slug: string;
  brandName: string;
  tagline: string;
  logoUrl: string;
  accentColor: BrandAccentColor;
  personalGreeting: string;
  baseDomain: string;
  portalUrl: string;
  resolvedBy: 'subdomain' | 'query' | 'none';
  isTenantSubdomain?: boolean;
  tenantSlug?: string;
}

export interface WorkspaceConfig {
  id?: string;
  name: string;
  ownerId: string;
  ownerName: string;
  approved?: boolean;
  approvalStatus?: 'pending' | 'approved' | 'suspended';
  phoneNumber: string;
  telephonyProvider: TelephonyProvider;
  voiceProvider: VoiceProvider;
  voiceId: string;
  voiceName: string;
  voiceStylePrompt: string;
  voiceTranscript: string;
  baseVoiceName: BaseVoiceName;
  activeVoiceDocId?: string;
  monthlyBudgetCents: number;
  balanceCents?: number;
  subdomainSlug?: string;
  brandName?: string;
  brandTagline?: string;
  brandLogoUrl?: string;
  brandAccentColor?: BrandAccentColor;
  personalGreeting?: string;
  portalBaseDomain?: string;
  portalUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface WorkspaceMember {
  id: string;
  uid: string;
  workspaceId: string;
  email: string;
  displayName: string;
  role: 'owner' | 'staff' | 'admin';
  inviteId?: string;
  active: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface StaffInvite {
  id: string;
  workspaceId: string;
  email: string;
  name: string;
  role: 'staff' | 'admin';
  token?: string;
  status: 'pending' | 'accepted' | 'revoked';
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ClonedVoice {
  id: string;
  workspaceId: string;
  ownerId?: string;
  name: string;
  voiceProvider: VoiceProvider;
  voiceId: string;
  stylePrompt: string;
  transcript: string;
  baseVoiceName: BaseVoiceName;
  verificationStatus?: 'pending_verification' | 'verified' | 'rejected';
  verificationPhrase?: string;
  speakerSimilarityScore?: number;
  consentAccepted?: boolean;
  consentRecordedAt?: string;
  hasSampleFile?: boolean;
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface OwnedPhoneNumber {
  id: string;
  workspaceId: string;
  ownerUserId: string;
  phoneNumber: string;
  friendlyName: string;
  telephonyProvider: SelectableTelephonyCarrier;
  providerNumberId: string;
  monthlyCostCents: number;
  status: 'active' | 'released';
  voiceEnabled: boolean;
  smsEnabled: boolean;
  purchasedBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface UserWallet {
  id: string;
  workspaceId: string;
  userId: string;
  email: string;
  displayName: string;
  balanceUsd: number;
  balanceCents: number;
  totalToppedUpCents: number;
  totalSpentCents: number;
  lowBalanceThresholdCents: number;
  lowBalanceNotified: boolean;
  lowBalanceNotifiedAt?: string;
  topupRequested: boolean;
  topupRequestedAmountCents: number;
  topupRequestedAt?: string;
  topupRequestNote: string;
  activePhoneNumber: string;
  activeTelephonyProvider: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface UsageLedgerEntry {
  id: string;
  workspaceId: string;
  userId: string;
  eventType: 'topup' | 'call' | 'sms' | 'number_purchase' | 'voice_tts' | 'refund' | 'adjustment';
  amountCents: number;
  balanceAfterCents: number;
  provider: string;
  referenceId: string;
  description: string;
  createdAt?: string;
}

export interface UserNotification {
  id: string;
  workspaceId: string;
  userId: string;
  kind: 'low_balance' | 'zero_balance' | 'topup_completed' | 'topup_request' | 'number_purchased';
  title: string;
  message: string;
  read: boolean;
  createdAt?: string;
}

export interface BillingRateCard {
  lowBalanceThresholdCents: number;
  liveCallCentsPerMin: number;
  standardCallCentsPerMin: number;
  smsCentsPerSegment: number;
  smsCentsUsCa?: number;
  smsCentsUk?: number;
  smsCentsAu?: number;
  smsCentsIntl?: number;
  freeVoiceCloneLimit?: number;
  voiceCloneExtraCents?: number;
  markupMultiplier: number;
}

export interface WalletAlertEvent {
  kind: 'low_balance' | 'zero_balance' | 'topup_completed' | 'wallet_update';
  balanceCents: number;
  balanceUsd: number;
  lowBalanceThresholdCents: number;
  lowBalance: boolean;
  exhausted: boolean;
  message?: string;
  providerCallId?: string;
}

export interface AvailablePhoneNumber {
  phoneNumber: string;
  region: string;
  provider: SelectableTelephonyCarrier;
  monthlyCostCents: number;
  upfrontCostCents: number;
  voiceEnabled: boolean;
  smsEnabled: boolean;
}

export interface CarrierBalanceEntry {
  configured: boolean;
  balance?: string;
  currency?: string;
  availableCredit?: string;
  creditLimit?: string;
  status?: string;
  error?: string;
}

export interface CarrierBalanceSnapshot {
  carriers: Partial<Record<SelectableTelephonyCarrier, CarrierBalanceEntry>>;
  fetchedAt: string;
}

export interface Contact {
  id: string;
  workspaceId: string;
  name: string;
  phone: string;
  company: string;
  notes: string;
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface SmsMessage {
  id: string;
  workspaceId: string;
  fromPhone?: string;
  toPhone?: string;
  contactPhone: string;
  contactName: string;
  direction: 'inbound' | 'outbound';
  body: string;
  status: 'received' | 'queued' | 'sent' | 'delivered' | 'failed';
  provider: string;
  providerMessageId: string;
  costCents: number;
  handledByUid: string;
  handledByName: string;
  errorMessage?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface SmsDraft {
  id: string;
  toPhone: string;
  contactName: string;
  fromPhone?: string;
  body: string;
  updatedAt: string;
}

export interface CallLog {
  id: string;
  workspaceId: string;
  userId?: string;
  contactPhone: string;
  contactName: string;
  direction: 'outbound' | 'inbound';
  status: 'ringing' | 'active' | 'completed' | 'failed' | 'local-preview';
  voiceMode: 'cloned-live' | 'scripted-tts';
  scriptText: string;
  durationSec: number;
  telephonyProvider: string;
  voiceProvider: string;
  providerCallId: string;
  estimatedCostCents: number;
  staffUid: string;
  staffName: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface VoiceScript {
  id: string;
  workspaceId: string;
  title: string;
  category: 'greeting' | 'appointment' | 'follow-up' | 'billing' | 'support';
  text: string;
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ProviderStatus {
  telephonyConfigured: boolean;
  telnyxConfigured?: boolean;
  telnyxSmsConfigured?: boolean;
  telnyxApiKeyConfigured?: boolean;
  telnyxFromNumberConfigured?: boolean;
  telnyxConnectionIdConfigured?: boolean;
  telnyxConnectionSource?: 'secret' | 'auto' | 'missing';
  telnyxAppName?: string;
  telnyxOutboundProfileAssigned?: boolean;
  telnyxCallControlAppCount?: number;
  telnyxNumberLinked?: boolean;
  telnyxConnectionError?: string;
  twilioConfigured?: boolean;
  signalwireConfigured?: boolean;
  signalwireFromNumber?: string;
  signalwireMissingFields?: string[];
  telnyxFromNumber?: string;
  twilioFromNumber?: string;
  selectedTelephonyProvider?: SelectableTelephonyCarrier | null;
  activeTelephonyProvider: SelectableTelephonyCarrier | null;
  fromNumber: string;
  voiceCloneConfigured: boolean;
  activeVoiceProvider: VoiceProvider;
  geminiConfigured: boolean;
  deepgramConfigured?: boolean;
  assemblyaiConfigured?: boolean;
  speechToSpeechAvailable?: boolean;
  rvcConfigured?: boolean;
  seedVcConfigured?: boolean;
  rvcWsUrlConfigured?: boolean;
  websocketEnabled?: boolean;
  webhookUrlTelnyx: string;
  webhookUrlTwilio: string;
  webhookUrlSignalwire?: string;
  callWebhookUrlTelnyx?: string;
  callWebhookUrlTwilio?: string;
  callWebhookUrlSignalwire?: string;
  publicWebhookReachable?: boolean;
  publicWebhookMessage?: string;
  publicWebhookSplitHost?: boolean;
  publicWebhookSplitMessage?: string;
}

export interface IncomingCallEvent {
  id: string;
  providerCallId: string;
  fromPhone: string;
  toPhone: string;
  contactName?: string;
  provider: 'telnyx' | 'twilio' | 'signalwire' | 'local-preview';
  channel?: 'pstn' | 'whatsapp';
  receivedAt: string;
}

export interface CallStatusEvent {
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

export interface VoiceAgentKnowledgeItem {
  id: string;
  label: string;
  kind: 'file' | 'url' | 'faq';
  detail: string;
  addedAt: string;
}

export interface VoiceAgentActionRule {
  id: string;
  label: string;
  description: string;
  enabled: boolean;
}

export type AgentOrbColor = 'rose' | 'cobalt' | 'coral' | 'violet' | 'amber' | 'berry';

export type AgentSpeakingSpeed = 'calm' | 'normal' | 'brisk';
export type AgentVoiceTone = 'warm' | 'professional' | 'concise' | 'energetic';
export type AgentAmbience = 'none' | 'soft_office' | 'quiet_cafe';
export type AgentScheduleMode = 'always' | 'business_hours' | 'after_hours';
export type AgentInboundRoutingMode = 'off' | 'instant' | 'fallback_ring';

export interface AgentApiTool {
  id: string;
  name: string;
  description: string;
  url: string;
  method: 'GET' | 'POST';
  authHeaderName?: string;
  authHeaderValue?: string;
  sampleParams?: string;
  enabled: boolean;
}

export interface AgentTranscriptTurn {
  speaker: string;
  text: string;
  at?: string;
}

export interface AgentCallSummary {
  id: string;
  agentId?: string;
  callerName: string;
  callerPhone: string;
  reason: string;
  bookedTime: string;
  sentiment: 'positive' | 'neutral' | 'urgent';
  summary: string;
  transcript?: AgentTranscriptTurn[];
  piiRedacted?: boolean;
  recordingUrl?: string;
  durationSec?: number;
  transferredToHuman?: boolean;
  webhookDelivered?: boolean;
  followUpSmsSent?: boolean;
  savedToContacts?: boolean;
  createdAt: string;
}

export interface VoiceAgentConfig {
  id: string;
  name: string;
  role: string;
  avatarId?: string;
  orbColor?: AgentOrbColor;
  voiceEngine?: AgentVoiceEngine;
  auraVoiceModel?: DeepgramAuraVoiceId;
  sttProvider?: AgentSttProvider;
  voiceName: string;
  voiceId?: string;
  phoneNumber: string;
  greeting: string;
  instructions: string;
  language: string;
  fallbackAction: 'transfer_owner' | 'take_message' | 'send_sms_followup';
  interruptionsEnabled?: boolean;
  silenceTimeoutSec?: number;
  // Voice personality & ambience
  speakingSpeed?: AgentSpeakingSpeed;
  voiceTone?: AgentVoiceTone;
  ambience?: AgentAmbience;
  // Business hours & after-hours schedule + real carrier transfer
  scheduleMode?: AgentScheduleMode;
  timezone?: string;
  businessHoursStart?: string;
  businessHoursEnd?: string;
  businessDays?: number[];
  afterHoursGreeting?: string;
  transferPhone?: string;
  autoTransferEnabled?: boolean;
  // Live mid-call API tools & post-call webhook
  apiTools?: AgentApiTool[];
  postCallWebhookUrl?: string;
  postCallWebhookSecret?: string;
  postCallWebhookEnabled?: boolean;
  // Auto follow-up SMS template
  autoFollowUpSmsEnabled?: boolean;
  autoFollowUpSmsTemplate?: string;
  // Inbound auto-answer routing
  inboundRoutingMode?: AgentInboundRoutingMode;
  inboundFallbackRingSec?: number;
  // Post-call extracted summaries & leads
  recentSummaries?: AgentCallSummary[];
  active: boolean;
  knowledge: VoiceAgentKnowledgeItem[];
  actions: VoiceAgentActionRule[];
  updatedAt: string;
}

export interface AgentSafetySettings {
  announceAi: boolean;
  recordingConsent: boolean;
  honorOptOut: boolean;
  dailySpendCapUsd: number;
  autoAnswerEnabled?: boolean;
  autoFollowUpSmsMasterEnabled?: boolean;
  autoSummarizeEnabled?: boolean;
  piiRedactionEnabled?: boolean;
  recordAgentCalls?: boolean;
  whatsappAutoReplyEnabled?: boolean;
  whatsappAssignedAgentId?: string;
  whatsappVoiceNoteAutoReply?: boolean;
  whatsappAutoTranslateEnabled?: boolean;
  whatsappInboundCallsEnabled?: boolean;
}

export interface WhatsAppIncomingCall {
  callId: string;
  fromPhone: string;
  contactName: string;
  status: 'ringing' | 'accepted' | 'rejected' | 'ended';
  hasSdpOffer: boolean;
  receivedAt: string;
}

export interface OutboundCampaignDraft {
  id: string;
  name: string;
  agentId: string;
  audience: string;
  scheduleLabel: string;
  status: 'scheduled' | 'running' | 'paused' | 'completed' | 'draft';
  contactCount?: number;
  completedCount?: number;
  answeredCount?: number;
  failedCount?: number;
  targetPhones?: string[];
  lastRunAt?: string;
  createdAt: string;
}

export interface BusinessVerificationRecord {
  status: 'not_submitted' | 'in_review' | 'verified';
  legalName: string;
  country: string;
  registrationNumber: string;
  website: string;
  address: string;
  documentName: string;
  submittedAt?: string;
}

export interface SupportTicket {
  id: string;
  topic: string;
  subject: string;
  email: string;
  message: string;
  status: 'open' | 'answered' | 'resolved';
  createdAt: string;
}

export type ActiveTab =
  | 'home'
  | 'dialer'
  | 'sms'
  | 'whatsapp'
  | 'contacts'
  | 'agents'
  | 'analytics'
  | 'voice'
  | 'account'
  | 'business'
  | 'numbers'
  | 'branding'
  | 'staff'
  | 'stack';
