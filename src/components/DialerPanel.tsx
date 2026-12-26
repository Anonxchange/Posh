import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Phone,
  PhoneOff,
  PhoneIncoming,
  Play,
  Sparkles,
  Volume2,
  VolumeX,
  Search,
  Send,
  Clock,
  CheckCircle2,
  AlertCircle,
  Mic,
  MicOff,
  Square,
  Radio,
  Zap,
  Info,
  Grid3x3,
  Delete,
  Cpu,
  Headphones,
  Languages,
  SlidersHorizontal,
  X,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Pause,
  User,
  Building2,
  Check,
} from 'lucide-react';
import type {
  AgentCallSummary,
  AgentOrbColor,
  AgentSafetySettings,
  CallLog,
  CallStatusEvent,
  ClonedVoice,
  Contact,
  DeepgramAuraVoiceId,
  LiveSpeechEngine,
  OwnedPhoneNumber,
  ProviderStatus,
  VoiceAgentConfig,
  VoiceScript,
  WorkspaceConfig,
} from '../types';
import { startAgentAmbience, type AgentAmbienceController } from '../utils/agentAmbience';
import { renderFollowUpSmsTemplate } from '../utils/workspaceExtras';
import { DEEPGRAM_AURA_VOICES, getDeepgramAuraVoiceLabel } from '../utils/workspaceExtras';
import { blobToBase64, decodeBase64ToBytes, readJsonResponse } from '../utils/http';
import {
  applyVoiceHighPassInPlace,
  decodeMulawBytesToFloat32,
  downsampleFloat32ToPcm16Bytes,
  encodePcm16BytesAsWav,
  type MicHighPassState,
  uint8ToBase64,
} from '../utils/audioCodec';
import { createMicWorkletBlobUrl, MIC_WORKLET_PROCESSOR_NAME } from '../utils/micWorklet';
import { createSileroVadDetector, type SileroVadInstance } from '../utils/sileroVad';
import {
  playBusyTone,
  playDtmfTone,
  playHangupTone,
  playUnreachableTone,
  startOutboundRingback,
  unlockAudio,
} from '../utils/ringtone';
import { formatCallServerLabel, formatVoiceEngineLabel } from '../utils/serverLabels';
import { StudioMicGlyph, StudioMicHardware } from './RealisticMic';
import { AGENT_ORB_PALETTES, AgentVoiceOrb } from './AgentVoiceOrb';
import {
  AcousticWaveBar,
  getContactPortraitUrl,
  getPersonInitials,
} from './DashboardIcons';
import { ResponsiveModal } from './ResponsiveModal';

interface DialerPanelProps {
  workspace: WorkspaceConfig | null;
  providerStatus: ProviderStatus | null;
  ownedNumbers?: OwnedPhoneNumber[];
  clonedVoices?: ClonedVoice[];
  agents?: VoiceAgentConfig[];
  onSaveAgents?: (next: VoiceAgentConfig[]) => void;
  agentSafety?: AgentSafetySettings;
  initialAgentId?: string;
  onClearInitialAgent?: () => void;
  onSelectClonedVoice?: (voice: ClonedVoice) => Promise<void>;
  contacts: Contact[];
  callLogs: CallLog[];
  scripts: VoiceScript[];
  prefillPhone: string;
  prefillName: string;
  prefillContext?: string;
  onClearPrefill: () => void;
  lastCallStatus?: (CallStatusEvent & { seq: number }) | null;
  acceptedIncomingCall?: {
    logId: string;
    providerCallId: string;
    mode: 'pstn' | 'local-preview';
    phone: string;
    name: string;
    startedAt: number;
    seq: number;
  } | null;
  onClearAcceptedIncoming?: () => void;
  onTestIncomingRing?: () => Promise<void>;
  onSelectTelephonyProvider?: (provider: 'telnyx' | 'twilio' | 'signalwire') => Promise<void>;
  switchingTelephony?: boolean;
  onAutoSetupTelnyx?: () => Promise<{
    ok: boolean;
    error?: string;
    connectionId?: string;
    numberLinked?: boolean;
  }>;
  onAttachTelnyxOutboundProfile?: (profileId?: string) => Promise<{
    ok: boolean;
    error?: string;
    outboundProfileId?: string;
  }>;
  settingUpTelnyx?: boolean;
  getToken: () => Promise<string>;
  onCreateCallLog: (entry: {
    contactPhone: string;
    contactName: string;
    status: CallLog['status'];
    voiceMode: CallLog['voiceMode'];
    scriptText: string;
    durationSec: number;
    telephonyProvider: string;
    voiceProvider: string;
    providerCallId: string;
    estimatedCostCents: number;
  }) => Promise<string>;
  onUpdateCallLog: (
    callId: string,
    patch: Partial<Pick<CallLog, 'status' | 'durationSec' | 'scriptText' | 'estimatedCostCents'>>,
  ) => Promise<void>;
}

const LIVE_ENGINE_STORAGE_KEY = 'relaytone_live_engine';
const MIC_CONTROL_STORAGE_KEY = 'relaytone_mic_control_mode';
const SPEAKER_VOLUME_STORAGE_KEY = 'relaytone_speaker_volume';
const ECHO_GUARD_STORAGE_KEY = 'relaytone_echo_guard_v3';
const HEADSET_MODE_STORAGE_KEY = 'relaytone_headset_mode';
const AUDIO_ROUTE_MODE_STORAGE_KEY = 'relaytone_audio_route_mode';
const AUDIO_OUTPUT_DEVICE_STORAGE_KEY = 'relaytone_audio_output_id';
const MIC_DEVICE_STORAGE_KEY = 'relaytone_mic_device_id';
const STT_LANGUAGE_STORAGE_KEY = 'relaytone_stt_language';
const STT_PROVIDER_STORAGE_KEY = 'relaytone_stt_provider';
const STT_KEYTERMS_TEXT_STORAGE_KEY = 'relaytone_stt_keyterms_text';
const STT_INCLUDE_CONTACTS_STORAGE_KEY = 'relaytone_stt_include_contacts';
const HIGH_CLARITY_CAPTURE_STORAGE_KEY = 'relaytone_high_clarity_capture';
const S2S_NOISE_ISOLATION_STORAGE_KEY = 'relaytone_s2s_noise_isolation';

type AudioRouteMode = 'normal' | 'headset' | 'loudspeaker';
type VadEngineMode = 'initializing' | 'silero-wasm' | 'dsp-fallback';

const STT_LANGUAGE_OPTIONS: Array<{ code: string; label: string }> = [
  { code: 'multi', label: 'Multilingual Auto' },
  { code: 'en-US', label: 'English (US)' },
  { code: 'en-GB', label: 'English (UK)' },
  { code: 'en-AU', label: 'English (AU)' },
  { code: 'en-IN', label: 'English (India)' },
  { code: 'es', label: 'Spanish' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'pt', label: 'Portuguese' },
  { code: 'it', label: 'Italian' },
  { code: 'nl', label: 'Dutch' },
  { code: 'hi', label: 'Hindi' },
  { code: 'ja', label: 'Japanese' },
  { code: 'ko', label: 'Korean' },
  { code: 'ru', label: 'Russian' },
  { code: 'ar', label: 'Arabic' },
  { code: 'zh', label: 'Mandarin Chinese' },
];

function parseCustomKeytermInput(raw: string): string[] {
  if (!raw.trim()) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,\n;]+/)) {
    const clean = part
      .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const lower = clean.toLowerCase();
    if (clean.length >= 2 && clean.length <= 48 && !seen.has(lower)) {
      seen.add(lower);
      out.push(clean);
    }
  }
  return out;
}

const KEYPAD_KEYS: Array<{ digit: string; sub: string }> = [
  { digit: '1', sub: '' },
  { digit: '2', sub: 'ABC' },
  { digit: '3', sub: 'DEF' },
  { digit: '4', sub: 'GHI' },
  { digit: '5', sub: 'JKL' },
  { digit: '6', sub: 'MNO' },
  { digit: '7', sub: 'PQRS' },
  { digit: '8', sub: 'TUV' },
  { digit: '9', sub: 'WXYZ' },
  { digit: '*', sub: '' },
  { digit: '0', sub: '+' },
  { digit: '#', sub: '' },
];

export function DialerPanel({
  workspace,
  providerStatus,
  ownedNumbers = [],
  clonedVoices = [],
  agents = [],
  onSaveAgents,
  agentSafety,
  initialAgentId,
  onClearInitialAgent,
  onSelectClonedVoice,
  contacts,
  callLogs,
  scripts,
  prefillPhone,
  prefillName,
  prefillContext,
  onClearPrefill,
  lastCallStatus,
  acceptedIncomingCall,
  onClearAcceptedIncoming,
  onTestIncomingRing,
  onSelectTelephonyProvider,
  switchingTelephony,
  onAutoSetupTelnyx,
  onAttachTelnyxOutboundProfile,
  settingUpTelnyx,
  getToken,
  onCreateCallLog,
  onUpdateCallLog,
}: DialerPanelProps) {
  const [toPhone, setToPhone] = useState(prefillPhone || '');
  const [contactName, setContactName] = useState(prefillName || '');
  const [scriptText, setScriptText] = useState('');
  const [agentGreeting, setAgentGreeting] = useState<string>(() => {
    const target = initialAgentId ? agents.find((a) => a.id === initialAgentId) : agents[0];
    return target?.greeting || '';
  });
  const [livePhrase, setLivePhrase] = useState('');
  const [callVoiceMode, setCallVoiceMode] = useState<'normal' | 'cloned' | 'voice-agent'>(() =>
    initialAgentId ? 'voice-agent' : 'cloned',
  );
  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => initialAgentId || agents[0]?.id || '');
  const [agentCallGoal, setAgentCallGoal] = useState<string>(prefillContext || '');
  const [loadedWhatsAppContext, setLoadedWhatsAppContext] = useState<string>(prefillContext || '');
  const [agentLiveTurns, setAgentLiveTurns] = useState<Array<{ speaker: 'caller' | 'agent'; text: string }>>([]);
  const [agentThinking, setAgentThinking] = useState(false);
  const [agentTakenOver, setAgentTakenOver] = useState(false);
  const [agentTransferred, setAgentTransferred] = useState(false);
  const [showAgentTransferBox, setShowAgentTransferBox] = useState(false);
  const [agentTransferPhoneInput, setAgentTransferPhoneInput] = useState('');
  const [transferringAgentCall, setTransferringAgentCall] = useState(false);
  const [agentEscalationNotice, setAgentEscalationNotice] = useState('');
  const agentTransferredRef = useRef(false);
  const agentOrbAudioLevelRef = useRef<number>(0);

  const selectedCallAgent = useMemo(
    () => agents.find((a) => a.id === selectedAgentId) || agents[0] || null,
    [agents, selectedAgentId],
  );
  const agentOrbColor = useMemo<AgentOrbColor>(() => {
    if (selectedCallAgent?.orbColor) return selectedCallAgent.orbColor;
    if (selectedCallAgent) {
      const idx = Math.max(0, agents.findIndex((a) => a.id === selectedCallAgent.id));
      return AGENT_ORB_PALETTES[idx % AGENT_ORB_PALETTES.length].id;
    }
    return 'rose';
  }, [selectedCallAgent, agents]);
  const callVoiceModeRef = useRef(callVoiceMode);
  const selectedCallAgentRef = useRef(selectedCallAgent);
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const agentSafetyRef = useRef(agentSafety);
  agentSafetyRef.current = agentSafety;
  const agentLiveTurnsRef = useRef(agentLiveTurns);
  agentLiveTurnsRef.current = agentLiveTurns;
  const agentCallAmbienceRef = useRef<AgentAmbienceController | null>(null);
  const agentCallGoalRef = useRef(agentCallGoal);
  const agentGreetingRef = useRef(agentGreeting);
  useEffect(() => {
    callVoiceModeRef.current = callVoiceMode;
    selectedCallAgentRef.current = selectedCallAgent;
    agentCallGoalRef.current = agentCallGoal;
    agentGreetingRef.current = agentGreeting;
  }, [callVoiceMode, selectedCallAgent, agentCallGoal, agentGreeting]);

  useEffect(() => {
    if (initialAgentId) {
      setCallVoiceMode('voice-agent');
      setSelectedAgentId(initialAgentId);
      const target = agents.find((a) => a.id === initialAgentId);
      if (target?.greeting) {
        setAgentGreeting(target.greeting);
      }
      onClearInitialAgent?.();
    }
  }, [initialAgentId, agents, onClearInitialAgent]);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'pstn' | 'local-preview'>('all');
  const [historyFromDate, setHistoryFromDate] = useState('');
  const [historyToDate, setHistoryToDate] = useState('');
  const [historyPage, setHistoryPage] = useState(1);
  const HISTORY_PAGE_SIZE = 25;
  const [historyCalls, setHistoryCalls] = useState<CallLog[] | null>(null);
  const [historyTotalCount, setHistoryTotalCount] = useState(0);
  const [historyTotalPages, setHistoryTotalPages] = useState(1);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [calling, setCalling] = useState(false);
  const [previewOnly, setPreviewOnly] = useState(false);
  const [liveEngine, setLiveEngine] = useState<LiveSpeechEngine>(() => {
    try {
      const saved = window.localStorage.getItem(LIVE_ENGINE_STORAGE_KEY);
      if (saved === 'speech-to-speech' || saved === 'streaming-stt-tts' || saved === 'rvc-stream') {
        return saved;
      }
    } catch {
      // ignore
    }
    return 'streaming-stt-tts';
  });
  const [micControlMode, setMicControlMode] = useState<'auto' | 'ptt'>(() => {
    try {
      const saved = window.localStorage.getItem(MIC_CONTROL_STORAGE_KEY);
      if (saved === 'ptt' || saved === 'auto') return saved;
    } catch {
      // ignore
    }
    return 'auto';
  });
  const [pttHeld, setPttHeld] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [micRecording, setMicRecording] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [micSpeechDetected, setMicSpeechDetected] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [callerSpeaking, setCallerSpeaking] = useState(false);
  const [speakerVolume, setSpeakerVolume] = useState<number>(() => {
    try {
      const saved = window.localStorage.getItem(SPEAKER_VOLUME_STORAGE_KEY);
      if (saved !== null) {
        const parsed = Number(saved);
        if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 1) return parsed;
      }
    } catch {
      // ignore
    }
    return 0.65;
  });
  const [speakerMuted, setSpeakerMuted] = useState(false);
  const [echoGuardEnabled, setEchoGuardEnabled] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem(ECHO_GUARD_STORAGE_KEY);
      if (saved === 'false') return false;
    } catch {
      // ignore
    }
    return true;
  });
  const [echoGuardActive, setEchoGuardActive] = useState(false);
  const [audioRouteMode, setAudioRouteMode] = useState<AudioRouteMode>(() => {
    try {
      const saved = window.localStorage.getItem(AUDIO_ROUTE_MODE_STORAGE_KEY);
      if (saved === 'normal' || saved === 'headset' || saved === 'loudspeaker') {
        return saved;
      }
      if (window.localStorage.getItem(HEADSET_MODE_STORAGE_KEY) === 'true') {
        return 'headset';
      }
    } catch {
      // ignore
    }
    return 'normal';
  });
  const headsetMode = audioRouteMode === 'headset';
  const [monitorSelfPstn, setMonitorSelfPstn] = useState(false);
  const [micDevices, setMicDevices] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [outputDevices, setOutputDevices] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [selectedMicId, setSelectedMicId] = useState<string>(() => {
    try {
      return window.localStorage.getItem(MIC_DEVICE_STORAGE_KEY) || 'default';
    } catch {
      return 'default';
    }
  });
  const [selectedOutputId, setSelectedOutputId] = useState<string>(() => {
    try {
      return window.localStorage.getItem(AUDIO_OUTPUT_DEVICE_STORAGE_KEY) || 'auto';
    } catch {
      return 'auto';
    }
  });
  const [wsConnected, setWsConnected] = useState(false);
  const [twilioStreamConnected, setTwilioStreamConnected] = useState<boolean | null>(null);
  const [liveCaption, setLiveCaption] = useState('');
  const [engineNotice, setEngineNotice] = useState('');
  const [conversionDelayMs, setConversionDelayMs] = useState<number | null>(null);
  const [sttLanguage, setSttLanguage] = useState<string>(() => {
    try {
      const migratedKey = 'relaytone_stt_lang_default_multi_v1';
      const saved = window.localStorage.getItem(STT_LANGUAGE_STORAGE_KEY);
      if (!window.localStorage.getItem(migratedKey)) {
        window.localStorage.setItem(migratedKey, '1');
        if (!saved || saved === 'en-US') {
          window.localStorage.setItem(STT_LANGUAGE_STORAGE_KEY, 'multi');
          return 'multi';
        }
      }
      return saved || 'multi';
    } catch {
      return 'multi';
    }
  });
  const [sttProvider, setSttProvider] = useState<'deepgram' | 'assemblyai'>(() => {
    try {
      const migratedKey = 'relaytone_stt_provider_default_aai_v1';
      const saved = window.localStorage.getItem(STT_PROVIDER_STORAGE_KEY);
      if (!window.localStorage.getItem(migratedKey)) {
        window.localStorage.setItem(migratedKey, '1');
        if (!saved || saved === 'deepgram') {
          window.localStorage.setItem(STT_PROVIDER_STORAGE_KEY, 'assemblyai');
          return 'assemblyai';
        }
      }
      return saved === 'deepgram' ? 'deepgram' : 'assemblyai';
    } catch {
      return 'assemblyai';
    }
  });
  const [customKeytermsText, setCustomKeytermsText] = useState<string>(() => {
    try {
      return window.localStorage.getItem(STT_KEYTERMS_TEXT_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });
  const [includeContactKeyterms, setIncludeContactKeyterms] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem(STT_INCLUDE_CONTACTS_STORAGE_KEY);
      return saved === null ? true : saved !== 'false';
    } catch {
      return true;
    }
  });
  const [highClarityCapture, setHighClarityCapture] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(HIGH_CLARITY_CAPTURE_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [s2sNoiseIsolation, setS2sNoiseIsolation] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(S2S_NOISE_ISOLATION_STORAGE_KEY) !== 'false';
    } catch {
      return true;
    }
  });
  const [showVocabDrawer, setShowVocabDrawer] = useState(false);
  const [sttConfigStatus, setSttConfigStatus] = useState('');
  const [vadEngine, setVadEngine] = useState<VadEngineMode>('initializing');
  const [vadSpeechProb, setVadSpeechProb] = useState(0);
  const [preCallRecording, setPreCallRecording] = useState(false);
  const [openingAudio, setOpeningAudio] = useState<{
    base64: string;
    mimeType: string;
    durationSec: number;
  } | null>(null);
  const [lastSpokenText, setLastSpokenText] = useState('');
  const [showKeypad, setShowKeypad] = useState(false);
  const [showKeypadModal, setShowKeypadModal] = useState(false);
  const [callOnHold, setCallOnHold] = useState(false);
  const holdPrevMuteRef = useRef<{ micMuted: boolean; speakerMuted: boolean }>({
    micMuted: false,
    speakerMuted: false,
  });
  // Strictly AI Agent mode only: Book Appointment state
  const [showBookingModal, setShowBookingModal] = useState(false);
  const [bookingDayOffset, setBookingDayOffset] = useState(0);
  const [selectedApptDayIdx, setSelectedApptDayIdx] = useState(0);
  const [selectedApptSlot, setSelectedApptSlot] = useState('2:00 PM');
  const [bookedApptBanner, setBookedApptBanner] = useState<{
    dayLabel: string;
    time: string;
    contactName: string;
    phone: string;
  } | null>(null);
  const [savedAppointments, setSavedAppointments] = useState<
    Array<{
      id: string;
      agentId: string;
      dayLabel: string;
      ymd: string;
      time: string;
      contactName: string;
      phone: string;
      createdAt: string;
    }>
  >(() => {
    try {
      const raw = window.localStorage.getItem('relaytone_agent_appointments_v1');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // ignore
    }
    return [];
  });
  const [dtmfSentHistory, setDtmfSentHistory] = useState('');
  const [sendingDtmf, setSendingDtmf] = useState(false);
  const [telnyxSetupFeedback, setTelnyxSetupFeedback] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [telnyxProfileIdInput, setTelnyxProfileIdInput] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [connectingSlowWarn, setConnectingSlowWarn] = useState(false);
  const [callOutcomeAlert, setCallOutcomeAlert] = useState<{
    kind: 'busy' | 'unreachable' | 'no-answer' | 'canceled' | 'failed';
    title: string;
    detail: string;
    phone?: string;
  } | null>(null);
  const [activeCall, setActiveCall] = useState<{
    logId: string;
    providerCallId: string;
    mode: 'pstn' | 'local-preview';
    phase: 'connecting' | 'ringing' | 'connected';
    startedAt: number;
    phone: string;
    name: string;
    accumulatedCostCents: number;
  } | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [lastAudioUrl, setLastAudioUrl] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeCallRef = useRef(activeCall);
  activeCallRef.current = activeCall;
  const micRecordingRef = useRef(micRecording);
  micRecordingRef.current = micRecording;
  const micMutedRef = useRef(micMuted);
  micMutedRef.current = micMuted;
  const micSpeechDetectedRef = useRef(micSpeechDetected);
  micSpeechDetectedRef.current = micSpeechDetected;
  const speakingRef = useRef(speaking);
  speakingRef.current = speaking;
  const liveEngineRef = useRef<LiveSpeechEngine>(liveEngine);
  liveEngineRef.current = liveEngine;
  const micControlModeRef = useRef<'auto' | 'ptt'>(micControlMode);
  micControlModeRef.current = micControlMode;
  const pttHeldRef = useRef(pttHeld);
  pttHeldRef.current = pttHeld;
  const speakerVolumeRef = useRef(speakerVolume);
  speakerVolumeRef.current = speakerVolume;
  const speakerMutedRef = useRef(speakerMuted);
  speakerMutedRef.current = speakerMuted;
  const echoGuardEnabledRef = useRef(echoGuardEnabled);
  echoGuardEnabledRef.current = echoGuardEnabled;
  const audioRouteModeRef = useRef<AudioRouteMode>(audioRouteMode);
  audioRouteModeRef.current = audioRouteMode;
  const headsetModeRef = useRef(headsetMode);
  headsetModeRef.current = headsetMode;
  const monitorSelfPstnRef = useRef(monitorSelfPstn);
  monitorSelfPstnRef.current = monitorSelfPstn;
  const selectedMicIdRef = useRef(selectedMicId);
  selectedMicIdRef.current = selectedMicId;
  const selectedOutputIdRef = useRef(selectedOutputId);
  selectedOutputIdRef.current = selectedOutputId;
  const outputDevicesRef = useRef(outputDevices);
  outputDevicesRef.current = outputDevices;
  const micDevicesRef = useRef(micDevices);
  micDevicesRef.current = micDevices;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const contactsRef = useRef(contacts);
  contactsRef.current = contacts;
  const sttLanguageRef = useRef(sttLanguage);
  sttLanguageRef.current = sttLanguage;
  const sttProviderRef = useRef<'deepgram' | 'assemblyai'>(sttProvider);
  sttProviderRef.current = sttProvider;
  const customKeytermsTextRef = useRef(customKeytermsText);
  customKeytermsTextRef.current = customKeytermsText;
  const includeContactKeytermsRef = useRef(includeContactKeyterms);
  includeContactKeytermsRef.current = includeContactKeyterms;
  const highClarityCaptureRef = useRef(highClarityCapture);
  highClarityCaptureRef.current = highClarityCapture;
  const s2sNoiseIsolationRef = useRef(s2sNoiseIsolation);
  s2sNoiseIsolationRef.current = s2sNoiseIsolation;
  const deepgramConfiguredRef = useRef(Boolean(providerStatus?.deepgramConfigured));
  deepgramConfiguredRef.current = Boolean(providerStatus?.deepgramConfigured);
  const assemblyaiConfiguredRef = useRef(Boolean(providerStatus?.assemblyaiConfigured));
  assemblyaiConfiguredRef.current = Boolean(providerStatus?.assemblyaiConfigured);
  const lastMicLevelAtRef = useRef<number>(0);
  const lastMicLevelValRef = useRef<number>(0);

  const liveWsRef = useRef<WebSocket | null>(null);
  const binaryPcmSupportedRef = useRef(false);
  const sttFallbackRef = useRef(false);
  const lastFlushPhraseAtRef = useRef(0);
  const lastKeepClockAtRef = useRef(0);
  const keepClockSilenceRef = useRef(new Uint8Array(4096)); // 128ms @ 16kHz mono PCM16 silence

  const buildSttKeytermsList = (
    rawCustomText: string,
    includeContactsFlag: boolean,
    callContactName?: string | null,
  ): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    let estTokens = 0;
    const addTerm = (raw?: string | null) => {
      if (!raw || out.length >= 100) return;
      const clean = raw
        .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const lower = clean.toLowerCase();
      if (clean.length < 2 || clean.length > 48 || seen.has(lower)) return;
      const words = clean.split(/[\s'-]+/).filter(Boolean).length;
      const tokenCost = Math.max(1, Math.ceil(words * 1.45) + 1);
      if (estTokens + tokenCost > 440) return;
      seen.add(lower);
      out.push(clean);
      estTokens += tokenCost;
    };

    for (const term of parseCustomKeytermInput(rawCustomText)) {
      addTerm(term);
    }
    if (includeContactsFlag) {
      addTerm(callContactName);
      addTerm(workspaceRef.current?.name);
      for (const c of (contactsRef.current || []).slice(0, 40)) {
        addTerm(c.name);
        addTerm(c.company);
      }
    }
    return out;
  };

  const collectSttKeyterms = (): string[] =>
    buildSttKeytermsList(
      customKeytermsTextRef.current,
      includeContactKeytermsRef.current,
      activeCallRef.current?.name || contactName,
    );

  const activeKeytermsPreview = useMemo(
    () =>
      buildSttKeytermsList(
        customKeytermsText,
        includeContactKeyterms,
        activeCall?.name || contactName,
      ),
    [customKeytermsText, includeContactKeyterms, activeCall?.name, contactName, contacts, workspace?.name],
  );

  const sendLiveSttConfig = (
    nextLanguage?: string,
    nextKeyterms?: string[],
    nextProvider?: 'deepgram' | 'assemblyai',
  ) => {
    const ws = liveWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        type: 'config',
        sttProvider: nextProvider ?? sttProviderRef.current,
        sttLanguage: nextLanguage ?? sttLanguageRef.current,
        keyterms: nextKeyterms ?? collectSttKeyterms(),
      }),
    );
  };

  const handleSelectSttProvider = (nextProvider: 'deepgram' | 'assemblyai') => {
    setSttProvider(nextProvider);
    sttProviderRef.current = nextProvider;
    try {
      window.localStorage.setItem(STT_PROVIDER_STORAGE_KEY, nextProvider);
    } catch {
      // ignore
    }
    if (liveWsRef.current?.readyState === WebSocket.OPEN) {
      setSttConfigStatus(
        nextProvider === 'assemblyai'
          ? 'Switching to AssemblyAI...'
          : 'Switching to Relaytone Turbo...',
      );
      sendLiveSttConfig(sttLanguageRef.current, collectSttKeyterms(), nextProvider);
    }
  };

  const handleSelectSttLanguage = (nextLang: string) => {
    setSttLanguage(nextLang);
    sttLanguageRef.current = nextLang;
    try {
      window.localStorage.setItem(STT_LANGUAGE_STORAGE_KEY, nextLang);
    } catch {
      // ignore
    }
    if (liveWsRef.current?.readyState === WebSocket.OPEN) {
      setSttConfigStatus('Updating recognition language...');
      sendLiveSttConfig(nextLang, collectSttKeyterms(), sttProviderRef.current);
    }
  };

  const handleChangeCustomKeytermsText = (nextText: string) => {
    setCustomKeytermsText(nextText);
    customKeytermsTextRef.current = nextText;
    try {
      window.localStorage.setItem(STT_KEYTERMS_TEXT_STORAGE_KEY, nextText);
    } catch {
      // ignore
    }
  };

  const handleToggleIncludeContacts = (checked: boolean) => {
    setIncludeContactKeyterms(checked);
    includeContactKeytermsRef.current = checked;
    try {
      window.localStorage.setItem(STT_INCLUDE_CONTACTS_STORAGE_KEY, checked ? 'true' : 'false');
    } catch {
      // ignore
    }
    const nextTerms = buildSttKeytermsList(
      customKeytermsTextRef.current,
      checked,
      activeCallRef.current?.name || contactName,
    );
    if (liveWsRef.current?.readyState === WebSocket.OPEN) {
      setSttConfigStatus('Updating vocabulary hints...');
      sendLiveSttConfig(sttLanguageRef.current, nextTerms);
    }
  };

  const handleImportVocabularyFromScripts = () => {
    const existing = new Set(
      parseCustomKeytermInput(customKeytermsTextRef.current).map((t) => t.toLowerCase()),
    );
    const additions: string[] = [];
    const pushCandidate = (candidate?: string | null) => {
      if (!candidate) return;
      const clean = candidate.replace(/[^\p{L}\p{N}\s'-]/gu, ' ').replace(/\s+/g, ' ').trim();
      const lower = clean.toLowerCase();
      if (clean.length >= 2 && clean.length <= 42 && !existing.has(lower)) {
        existing.add(lower);
        additions.push(clean);
      }
    };
    for (const c of contacts.slice(0, 20)) {
      pushCandidate(c.name);
      pushCandidate(c.company);
    }
    for (const s of scripts.slice(0, 10)) {
      const capMatches = s.text.match(/\b[A-Z][A-Za-z0-9'-]{2,}(?:\s+[A-Z][A-Za-z0-9'-]{2,})?\b/g) || [];
      for (const m of capMatches) {
        pushCandidate(m);
      }
    }
    if (additions.length === 0) {
      setSttConfigStatus('No new contact or script terms found to add.');
      return;
    }
    const currentText = customKeytermsTextRef.current.trim();
    const merged = currentText ? `${currentText}, ${additions.slice(0, 25).join(', ')}` : additions.slice(0, 25).join(', ');
    handleChangeCustomKeytermsText(merged);
    if (liveWsRef.current?.readyState === WebSocket.OPEN) {
      const nextTerms = buildSttKeytermsList(
        merged,
        includeContactKeytermsRef.current,
        activeCallRef.current?.name || contactName,
      );
      sendLiveSttConfig(sttLanguageRef.current, nextTerms);
    }
    setSttConfigStatus(`Added ${Math.min(25, additions.length)} terms.`);
  };

  const handleApplyVocabularyLive = () => {
    if (liveWsRef.current?.readyState === WebSocket.OPEN) {
      setSttConfigStatus('Applying vocabulary hints...');
      sendLiveSttConfig(sttLanguageRef.current, collectSttKeyterms());
    } else {
      setSttConfigStatus(`Saved ${activeKeytermsPreview.length} active hints for next call.`);
    }
  };

  const sendPcmFrameToLiveWs = (
    ws: WebSocket,
    kind: 'mic_pcm16' | 'rvc_pcm16',
    pcm16Bytes: Uint8Array,
  ) => {
    if (binaryPcmSupportedRef.current) {
      const frame = new Uint8Array(1 + pcm16Bytes.byteLength);
      frame[0] = kind === 'rvc_pcm16' ? 0x02 : 0x01;
      frame.set(pcm16Bytes, 1);
      ws.send(frame);
    } else {
      ws.send(JSON.stringify({ type: kind, pcm16Base64: uint8ToBase64(pcm16Bytes) }));
    }
  };
  const playbackCtxRef = useRef<AudioContext | null>(null);
  const callerGainRef = useRef<GainNode | null>(null);
  const callerCompressorRef = useRef<DynamicsCompressorNode | null>(null);
  const previewGainRef = useRef<GainNode | null>(null);
  const previewCompressorRef = useRef<DynamicsCompressorNode | null>(null);
  const outputBusRef = useRef<GainNode | null>(null);
  const mediaSinkDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const sinkAudioRef = useRef<HTMLAudioElement | null>(null);
  const outputRoutedViaElementRef = useRef(false);
  const lastAppliedSinkIdRef = useRef<string>('');
  const autoSelectedHeadsetMicRef = useRef(false);
  const previewSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const callerSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextPreviewTimeRef = useRef<number>(0);
  const nextCallerTimeRef = useRef<number>(0);
  const previewDuckUntilRef = useRef<number>(0);
  const speakerDuckUntilRef = useRef<number>(0);
  const callerLoudUntilRef = useRef<number>(0);
  const callerRmsRef = useRef<number>(0);
  const lastCallerTimerResetAtRef = useRef<number>(0);
  const callerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speakingSafetyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const echoGuardUntilRef = useRef<number>(0);
  const echoGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const agentBrowserPlayingRef = useRef<boolean>(false);
  const agentPlaybackEndTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sendAgentPlaybackState = (playing: boolean, tailMs = 0) => {
    if (callVoiceModeRef.current !== 'voice-agent') return;
    const ws = liveWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: 'agent_playback_state', playing, tailMs }));
    } catch {
      // ignore
    }
  };

  const scheduleAgentPlaybackDone = (decayMs = 200, retryCount = 0) => {
    if (callVoiceModeRef.current !== 'voice-agent') return;
    if (agentPlaybackEndTimerRef.current) {
      clearTimeout(agentPlaybackEndTimerRef.current);
      agentPlaybackEndTimerRef.current = null;
    }
    agentPlaybackEndTimerRef.current = setTimeout(() => {
      agentPlaybackEndTimerRef.current = null;
      const audioElPlaying = Boolean(
        audioRef.current && !audioRef.current.paused && !audioRef.current.ended && audioRef.current.readyState >= 2,
      );
      const stillQueued =
        previewSourcesRef.current.size > 0 ||
        Boolean(playbackCtxRef.current && nextPreviewTimeRef.current > playbackCtxRef.current.currentTime + 0.04);
      if (!audioElPlaying && !stillQueued && !speakingRef.current) {
        agentBrowserPlayingRef.current = false;
        sendAgentPlaybackState(false, 80);
      } else if (retryCount < 18) {
        scheduleAgentPlaybackDone(320, retryCount + 1);
      } else {
        // Failsafe: never allow browser playback lock to stay stuck permanently
        speakingRef.current = false;
        setSpeaking(false);
        agentBrowserPlayingRef.current = false;
        sendAgentPlaybackState(false, 60);
      }
    }, decayMs);
  };

  const micStreamSessionRef = useRef<{
    active: boolean;
    stream: MediaStream;
    captureCtx: AudioContext | null;
    workletNode: AudioWorkletNode | null;
    workletBlobUrl: string | null;
    processor: ScriptProcessorNode | null;
    silentGain: GainNode | null;
    preRoll: Uint8Array[];
    pendingWsChunks: Uint8Array[];
    utteranceChunks: Uint8Array[];
    speechDetected: boolean;
    consecutiveVoiceFrames: number;
    wasPttHeld: boolean;
    pttTailUntil: number;
    lastVoiceAt: number;
    silenceSince: number;
    segmentStartedAt: number;
    noiseFloor: number;
    sileroVad: SileroVadInstance | null;
    sileroReady: boolean;
    sileroProb: number;
    wasSpeakerDucked: boolean;
    s2sCooldownUntil: number;
    lastProbUiAt: number;
    lastProbUiVal: number;
  } | null>(null);

  const preCallRecorderRef = useRef<MediaRecorder | null>(null);
  const preCallChunksRef = useRef<Blob[]>([]);
  const preCallStartedAtRef = useRef<number>(0);
  const outboundRingStopRef = useRef<(() => void) | null>(null);
  const pendingOpeningClipRef = useRef<{ base64: string; mimeType: string } | null>(null);
  const finalizedLogIdsRef = useRef<Set<string>>(new Set());
  const autoMicStartedForCallRef = useRef<string>('');
  const preWarmedStreamRef = useRef<MediaStream | null>(null);
  const preWarmedCaptureCtxRef = useRef<AudioContext | null>(null);
  const consecutiveTerminalPollsRef = useRef<number>(0);
  const handledStatusSeqRef = useRef<number>(0);

  const elevenS2sConfigured = Boolean(
    providerStatus?.speechToSpeechAvailable &&
      workspace?.voiceProvider === 'elevenlabs' &&
      workspace?.voiceId &&
      !workspace.voiceId.startsWith('gemini-'),
  );
  const rvcConfigured = Boolean(providerStatus?.seedVcConfigured || providerStatus?.rvcConfigured);

  const handleSelectEngine = (nextEngine: LiveSpeechEngine) => {
    setLiveEngine(nextEngine);
    liveEngineRef.current = nextEngine;
    setEngineNotice('');
    setLiveCaption('');
    try {
      window.localStorage.setItem(LIVE_ENGINE_STORAGE_KEY, nextEngine);
    } catch {
      // ignore
    }
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      liveWsRef.current.send(
        JSON.stringify({
          type: 'switch_engine',
          engine: nextEngine,
        }),
      );
    }
  };

  const handleToggleS2sNoiseIsolation = () => {
    const next = !s2sNoiseIsolationRef.current;
    setS2sNoiseIsolation(next);
    s2sNoiseIsolationRef.current = next;
    try {
      window.localStorage.setItem(S2S_NOISE_ISOLATION_STORAGE_KEY, next ? 'true' : 'false');
    } catch {
      // ignore
    }
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      liveWsRef.current.send(
        JSON.stringify({
          type: 'config',
          s2sNoiseIsolation: next,
        }),
      );
    }
  };

  const notifyMicActivity = (active: boolean) => {
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      try {
        liveWsRef.current.send(JSON.stringify({ type: 'mic_activity', active }));
      } catch {
        // ignore
      }
    }
  };

  const updateMicLevelMeter = (rms: number) => {
    const nextLevel = rms <= 0 ? 0 : Math.min(100, Math.round(rms * 850));
    const now = Date.now();
    if (nextLevel === 0) {
      if (lastMicLevelValRef.current !== 0) {
        lastMicLevelValRef.current = 0;
        lastMicLevelAtRef.current = now;
        setMicLevel(0);
      }
      return;
    }
    if (
      now - lastMicLevelAtRef.current >= 75 &&
      Math.abs(nextLevel - lastMicLevelValRef.current) >= 3
    ) {
      lastMicLevelValRef.current = nextLevel;
      lastMicLevelAtRef.current = now;
      setMicLevel(nextLevel);
    }
  };

  const buildMicAudioConstraints = (deviceId?: string): MediaTrackConstraints => {
    const targetId = (deviceId ?? selectedMicIdRef.current ?? '').trim();
    const rawConsonants = highClarityCaptureRef.current;
    return {
      ...(targetId && targetId !== 'default' ? { deviceId: { ideal: targetId } } : {}),
      channelCount: { ideal: 1 },
      echoCancellation: true,
      noiseSuppression: !rawConsonants,
      autoGainControl: !rawConsonants,
    };
  };

  const pickPreferredSinkId = (
    mode: AudioRouteMode,
    outputs: Array<{ deviceId: string; label: string }>,
    explicitOutputId: string,
  ): string => {
    if (explicitOutputId && explicitOutputId !== 'auto') {
      const exact = outputs.find((d) => d.deviceId === explicitOutputId);
      if (exact) return exact.deviceId;
    }
    if (mode === 'headset') {
      const headsetOut = outputs.find(
        (d) =>
          d.deviceId !== 'default' &&
          /headset|headphone|earphone|earbud|airpod|buds|bluetooth|hands-free|handsfree|usb audio|wireless/i.test(
            d.label,
          ) &&
          !/speakerphone|built-in speaker/i.test(d.label),
      );
      if (headsetOut) return headsetOut.deviceId;
      const commOut = outputs.find((d) => d.deviceId === 'communications');
      if (commOut) return commOut.deviceId;
    } else if (mode === 'normal') {
      const earpieceOut = outputs.find(
        (d) =>
          d.deviceId === 'communications' ||
          /earpiece|handset|receiver|communications/i.test(d.label),
      );
      if (earpieceOut) return earpieceOut.deviceId;
    } else if (mode === 'loudspeaker') {
      const speakerOut = outputs.find(
        (d) =>
          /built-in.*speaker|macbook.*speaker|loudspeaker|\bspeaker\b/i.test(d.label) &&
          !/headphone|headset|earphone|bluetooth/i.test(d.label),
      );
      if (speakerOut) return speakerOut.deviceId;
    }
    return 'default';
  };

  const findPreferredHeadsetMicId = (
    inputs: Array<{ deviceId: string; label: string }>,
  ): string | null => {
    const headsetMic = inputs.find(
      (d) =>
        d.deviceId !== 'default' &&
        d.deviceId !== 'communications' &&
        /headset|headphone|earphone|earbud|airpod|buds|bluetooth|hands-free|handsfree/i.test(
          d.label,
        ),
    );
    return headsetMic ? headsetMic.deviceId : null;
  };

  const applyPlaybackSink = async (force = false) => {
    const desiredSink = pickPreferredSinkId(
      audioRouteModeRef.current,
      outputDevicesRef.current,
      selectedOutputIdRef.current,
    );
    if (!force && lastAppliedSinkIdRef.current === desiredSink && playbackCtxRef.current) {
      return;
    }
    lastAppliedSinkIdRef.current = desiredSink;

    // 1. Sync HTML <audio> element used for one-shot WAV playback
    const mainAudio = audioRef.current as (HTMLAudioElement & {
      setSinkId?: (id: string) => Promise<void>;
    }) | null;
    if (mainAudio && typeof mainAudio.setSinkId === 'function') {
      try {
        await mainAudio.setSinkId(desiredSink === 'default' ? '' : desiredSink);
      } catch {
        // ignore unsupported sinkId on current platform
      }
    }

    // 2. Sync Web Audio playbackCtx
    const ctx = playbackCtxRef.current as (AudioContext & {
      setSinkId?: (id: string) => Promise<void>;
    }) | null;
    const bus = outputBusRef.current;
    if (!ctx || ctx.state === 'closed' || !bus) return;

    // Always route Web Audio through MediaStreamAudioDestinationNode -> <audio> when supported
    // so Chromium's native Acoustic Echo Cancellation (AEC) gets a real reference signal of the caller's voice
    // instead of bypassing AEC via AudioContext.destination.
    const bridgeAudio = sinkAudioRef.current as (HTMLAudioElement & {
      setSinkId?: (id: string) => Promise<void>;
    }) | null;
    if (bridgeAudio && typeof ctx.createMediaStreamDestination === 'function') {
      try {
        if (!mediaSinkDestRef.current) {
          mediaSinkDestRef.current = ctx.createMediaStreamDestination();
        }
        if (!outputRoutedViaElementRef.current) {
          try {
            bus.disconnect(ctx.destination);
          } catch {
            // ignore
          }
          bus.connect(mediaSinkDestRef.current);
          outputRoutedViaElementRef.current = true;
        }
        if (bridgeAudio.srcObject !== mediaSinkDestRef.current.stream) {
          bridgeAudio.srcObject = mediaSinkDestRef.current.stream;
        }
        if (typeof bridgeAudio.setSinkId === 'function') {
          try {
            await bridgeAudio.setSinkId(desiredSink === 'default' ? '' : desiredSink);
          } catch {
            // ignore if device disconnected or OS locked sink
          }
        }
        await bridgeAudio.play();
        return;
      } catch {
        if (outputRoutedViaElementRef.current) {
          try {
            if (mediaSinkDestRef.current) bus.disconnect(mediaSinkDestRef.current);
          } catch {
            // ignore
          }
          try {
            bus.connect(ctx.destination);
          } catch {
            // ignore
          }
          outputRoutedViaElementRef.current = false;
        }
      }
    }

    if (typeof ctx.setSinkId === 'function') {
      try {
        await ctx.setSinkId(desiredSink === 'default' ? '' : desiredSink);
      } catch {
        // ignore if device disconnected or OS locked sink
      }
    }
  };

  const refreshAudioDevices = async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices
        .filter((d) => d.kind === 'audioinput')
        .map((d, idx) => ({
          deviceId: d.deviceId || `mic-${idx}`,
          label:
            d.label?.trim() ||
            (d.deviceId === 'default' ? 'System Default Mic' : `Microphone ${idx + 1}`),
        }));
      const outputs = devices
        .filter((d) => d.kind === 'audiooutput')
        .map((d, idx) => ({
          deviceId: d.deviceId || `out-${idx}`,
          label:
            d.label?.trim() ||
            (d.deviceId === 'default'
              ? 'System Default Speaker'
              : d.deviceId === 'communications'
                ? 'Call Earpiece / Headset'
                : `Audio Output ${idx + 1}`),
        }));
      setMicDevices(inputs);
      micDevicesRef.current = inputs;
      setOutputDevices(outputs);
      outputDevicesRef.current = outputs;
      void applyPlaybackSink(false);
    } catch {
      // ignore permission/enumerate issues
    }
  };

  useEffect(() => {
    void refreshAudioDevices();
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    const onDeviceChange = () => {
      void refreshAudioDevices().then(() => {
        void applyPlaybackSink(true);
      });
    };
    md.addEventListener('devicechange', onDeviceChange);
    return () => {
      md.removeEventListener('devicechange', onDeviceChange);
    };
  }, []);

  useEffect(() => {
    if (!workspace) return;
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      try {
        liveWsRef.current.send(
          JSON.stringify({
            type: 'config',
            engine: liveEngineRef.current,
            voiceProvider: workspace.voiceProvider || '',
            voiceId: workspace.voiceId || '',
            stylePrompt: workspace.voiceStylePrompt || '',
            baseVoiceName: workspace.baseVoiceName || 'Charon',
          }),
        );
      } catch {
        // ignore
      }
    }
  }, [workspace?.voiceProvider, workspace?.voiceId, workspace?.voiceStylePrompt, workspace?.baseVoiceName]);

  const stopCallerAudioPlayback = () => {
    for (const src of callerSourcesRef.current) {
      try {
        src.stop();
      } catch {
        // ignore
      }
    }
    callerSourcesRef.current.clear();
    nextCallerTimeRef.current = 0;
    callerLoudUntilRef.current = 0;
    callerRmsRef.current = 0;
    lastCallerTimerResetAtRef.current = 0;
    if (callerTimerRef.current) {
      clearTimeout(callerTimerRef.current);
      callerTimerRef.current = null;
    }
    setCallerSpeaking(false);
  };

  const isCallerReturnDucked = () => {
    if (speakerMutedRef.current) return true;
    if (!echoGuardEnabledRef.current) return false;
    if (activeCallRef.current?.mode !== 'pstn') return false;
    return Date.now() < echoGuardUntilRef.current;
  };

  const syncAudioGains = () => {
    const vol = speakerMutedRef.current ? 0 : Math.max(0, Math.min(1, speakerVolumeRef.current));
    const routeMode = audioRouteModeRef.current;
    if (speakerMutedRef.current) {
      stopCallerAudioPlayback();
    }
    const callerMultiplier =
      routeMode === 'loudspeaker' ? 1.22 : routeMode === 'headset' ? 0.92 : 0.68;
    const previewMultiplier =
      routeMode === 'loudspeaker' ? 1.0 : routeMode === 'headset' ? 0.85 : 0.65;
    const ctx = playbackCtxRef.current;
    if (ctx && ctx.state !== 'closed') {
      const pttSpeakerDuck =
        micControlModeRef.current === 'ptt' && pttHeldRef.current && !headsetModeRef.current ? 0.28 : 1;
      const targetCallerGain = speakerMutedRef.current ? 0 : vol * callerMultiplier * pttSpeakerDuck;
      if (callerGainRef.current) {
        callerGainRef.current.gain.setTargetAtTime(targetCallerGain, ctx.currentTime, 0.015);
      }
      if (previewGainRef.current) {
        previewGainRef.current.gain.setTargetAtTime(vol * previewMultiplier, ctx.currentTime, 0.012);
      }
      if (callerCompressorRef.current) {
        if (routeMode === 'loudspeaker') {
          callerCompressorRef.current.threshold.setTargetAtTime(-14, ctx.currentTime, 0.02);
          callerCompressorRef.current.ratio.setTargetAtTime(2.6, ctx.currentTime, 0.02);
        } else if (routeMode === 'headset') {
          callerCompressorRef.current.threshold.setTargetAtTime(-10, ctx.currentTime, 0.02);
          callerCompressorRef.current.ratio.setTargetAtTime(1.8, ctx.currentTime, 0.02);
        } else {
          // Normal Call: natural private earpiece dynamics without aggressive room-level pumping
          callerCompressorRef.current.threshold.setTargetAtTime(-8, ctx.currentTime, 0.02);
          callerCompressorRef.current.ratio.setTargetAtTime(1.5, ctx.currentTime, 0.02);
        }
      }
    }
    const elScale = routeMode === 'normal' ? 0.72 : routeMode === 'headset' ? 0.9 : 1;
    if (audioRef.current) {
      audioRef.current.volume = Math.max(0, Math.min(1, speakerVolumeRef.current * elScale));
      audioRef.current.muted = speakerMutedRef.current;
    }
    if (sinkAudioRef.current) {
      sinkAudioRef.current.volume = 1;
      sinkAudioRef.current.muted = speakerMutedRef.current;
    }
  };

  const clearEchoGuardWindow = () => {
    if (echoGuardTimerRef.current) {
      clearTimeout(echoGuardTimerRef.current);
      echoGuardTimerRef.current = null;
    }
    echoGuardUntilRef.current = 0;
    setEchoGuardActive(false);
    syncAudioGains();
  };

  const triggerEchoGuardWindow = (durationMs: number) => {
    if (!echoGuardEnabledRef.current || activeCallRef.current?.mode !== 'pstn') {
      return;
    }
    const boundedMs = Math.max(160, Math.min(2800, Math.round(durationMs)));
    const nextUntil = Date.now() + boundedMs;
    if (nextUntil > echoGuardUntilRef.current) {
      echoGuardUntilRef.current = nextUntil;
    }
    setEchoGuardActive(true);
    syncAudioGains();
    if (echoGuardTimerRef.current) clearTimeout(echoGuardTimerRef.current);
    const waitMs = Math.max(50, echoGuardUntilRef.current - Date.now());
    echoGuardTimerRef.current = setTimeout(() => {
      echoGuardTimerRef.current = null;
      if (Date.now() >= echoGuardUntilRef.current) {
        echoGuardUntilRef.current = 0;
        setEchoGuardActive(false);
        syncAudioGains();
      }
    }, waitMs);
  };

  const handleSelectMicControlMode = (nextMode: 'auto' | 'ptt') => {
    const session = micStreamSessionRef.current;
    const wsOpen = Boolean(liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN);
    if (session && session.speechDetected && !micMutedRef.current) {
      if (liveEngineRef.current === 'rvc-stream' && wsOpen) {
        liveWsRef.current!.send(JSON.stringify({ type: 'rvc_flush' }));
      } else if (liveEngineRef.current === 'streaming-stt-tts' && !sttFallbackRef.current && wsOpen) {
        liveWsRef.current!.send(JSON.stringify({ type: 'flush_phrase' }));
      } else if (session.utteranceChunks.length > 0) {
        flushUtteranceChunks(false);
      }
    } else if (wsOpen) {
      liveWsRef.current!.send(JSON.stringify({ type: 'clear_mic_buffer' }));
    }

    setMicControlMode(nextMode);
    micControlModeRef.current = nextMode;
    if (wsOpen) {
      liveWsRef.current!.send(JSON.stringify({ type: 'config', micControlMode: nextMode }));
    }
    setPttHeld(false);
    pttHeldRef.current = false;
    setMicSpeechDetected(false);
    micSpeechDetectedRef.current = false;
    setLiveCaption('');
    notifyMicActivity(false);

    if (session) {
      session.speechDetected = false;
      session.consecutiveVoiceFrames = 0;
      session.wasPttHeld = false;
      session.pttTailUntil = 0;
      session.utteranceChunks = [];
      session.preRoll = [];
      session.pendingWsChunks = [];
    }

    if (nextMode === 'ptt') {
      micMutedRef.current = false;
      setMicMuted(false);
      if (session?.active) {
        session.stream.getAudioTracks().forEach((t) => {
          t.enabled = true;
        });
        if (
          session.captureCtx &&
          session.captureCtx.state !== 'running' &&
          session.captureCtx.state !== 'closed'
        ) {
          void session.captureCtx.resume().catch(() => {});
        }
      } else if (activeCallRef.current?.phase === 'connected') {
        void startLiveMicSession();
      }
    }

    try {
      window.localStorage.setItem(MIC_CONTROL_STORAGE_KEY, nextMode);
    } catch {
      // ignore
    }
    syncAudioGains();
  };

  const handleToggleSpeakerMuted = () => {
    const next = !speakerMutedRef.current;
    speakerMutedRef.current = next;
    setSpeakerMuted(next);
    syncAudioGains();
  };

  const handleChangeSpeakerVolume = (nextVol: number) => {
    const clamped = Math.max(0, Math.min(1, nextVol));
    speakerVolumeRef.current = clamped;
    setSpeakerVolume(clamped);
    if (clamped > 0 && speakerMutedRef.current) {
      speakerMutedRef.current = false;
      setSpeakerMuted(false);
    }
    try {
      window.localStorage.setItem(SPEAKER_VOLUME_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
    syncAudioGains();
  };

  const handleToggleEchoGuard = () => {
    const next = !echoGuardEnabledRef.current;
    echoGuardEnabledRef.current = next;
    setEchoGuardEnabled(next);
    if (!next) {
      clearEchoGuardWindow();
    } else {
      syncAudioGains();
    }
    try {
      window.localStorage.setItem(ECHO_GUARD_STORAGE_KEY, next ? 'true' : 'false');
    } catch {
      // ignore
    }
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      liveWsRef.current.send(
        JSON.stringify({
          type: 'config',
          echoGuardEnabled: activeCallRef.current?.mode === 'pstn' && !headsetModeRef.current && next,
        }),
      );
    }
  };

  const handleSelectAudioRouteMode = async (nextMode: AudioRouteMode) => {
    audioRouteModeRef.current = nextMode;
    headsetModeRef.current = nextMode === 'headset';
    setAudioRouteMode(nextMode);
    if (nextMode === 'headset') {
      previewDuckUntilRef.current = 0;
      speakerDuckUntilRef.current = 0;
      callerLoudUntilRef.current = 0;
      callerRmsRef.current = 0;
      // When switching to Headset and Output was locked on a non-headset manual device, reset to Auto headset routing
      const manualOut = outputDevicesRef.current.find((d) => d.deviceId === selectedOutputIdRef.current);
      if (
        selectedOutputIdRef.current !== 'auto' &&
        manualOut &&
        !/headset|headphone|earphone|earbud|airpod|buds|bluetooth|hands-free/i.test(manualOut.label)
      ) {
        selectedOutputIdRef.current = 'auto';
        setSelectedOutputId('auto');
        try {
          window.localStorage.setItem(AUDIO_OUTPUT_DEVICE_STORAGE_KEY, 'auto');
        } catch {
          // ignore
        }
      }
      // Also auto-switch to connected headset microphone if user is on System Default
      const hsMicId = findPreferredHeadsetMicId(micDevicesRef.current);
      if (hsMicId && selectedMicIdRef.current === 'default') {
        autoSelectedHeadsetMicRef.current = true;
        await applyMicDeviceSelection(hsMicId);
      }
    } else if (nextMode === 'loudspeaker' || nextMode === 'normal') {
      // If user left Output locked to a specific headset device and tapped Normal/Loudspeaker, switch back to Auto
      if (selectedOutputIdRef.current !== 'auto') {
        selectedOutputIdRef.current = 'auto';
        setSelectedOutputId('auto');
        try {
          window.localStorage.setItem(AUDIO_OUTPUT_DEVICE_STORAGE_KEY, 'auto');
        } catch {
          // ignore
        }
      }
      if (autoSelectedHeadsetMicRef.current) {
        autoSelectedHeadsetMicRef.current = false;
        await applyMicDeviceSelection('default');
      }
    }
    try {
      window.localStorage.setItem(AUDIO_ROUTE_MODE_STORAGE_KEY, nextMode);
      window.localStorage.setItem(HEADSET_MODE_STORAGE_KEY, nextMode === 'headset' ? 'true' : 'false');
    } catch {
      // ignore
    }
    await applyPlaybackSink(true);
    syncAudioGains();
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      liveWsRef.current.send(
        JSON.stringify({
          type: 'config',
          echoGuardEnabled:
            activeCallRef.current?.mode === 'pstn' &&
            nextMode !== 'headset' &&
            echoGuardEnabledRef.current,
        }),
      );
    }
  };

  const handleSelectOutputDevice = async (nextOutputId: string) => {
    selectedOutputIdRef.current = nextOutputId;
    setSelectedOutputId(nextOutputId);
    try {
      window.localStorage.setItem(AUDIO_OUTPUT_DEVICE_STORAGE_KEY, nextOutputId);
    } catch {
      // ignore
    }
    await applyPlaybackSink(true);
    syncAudioGains();
  };

  const handleToggleMonitorSelfPstn = () => {
    const next = !monitorSelfPstnRef.current;
    monitorSelfPstnRef.current = next;
    setMonitorSelfPstn(next);
    if (!next) {
      stopPreviewAudioPlayback();
    }
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      liveWsRef.current.send(
        JSON.stringify({
          type: 'config',
          monitorSelf: activeCallRef.current?.mode === 'local-preview' || next,
        }),
      );
    }
  };

  const stopOutboundRing = () => {
    if (outboundRingStopRef.current) {
      outboundRingStopRef.current();
      outboundRingStopRef.current = null;
    }
  };

  const startOutboundRingIfNeeded = () => {
    if (!outboundRingStopRef.current) {
      outboundRingStopRef.current = startOutboundRingback();
    }
  };

  const buildCallOutcomeInfo = (opts: {
    failureKind?: 'busy' | 'unreachable' | 'no-answer' | 'canceled' | 'failed';
    failureReason?: string;
    rawStatus?: string;
    sipCode?: string;
    notificationSummary?: string;
    wasPreConnect: boolean;
    phone?: string;
  }) => {
    const raw = (opts.rawStatus || '').toLowerCase();
    let kind: 'busy' | 'unreachable' | 'no-answer' | 'canceled' | 'failed' =
      opts.failureKind ||
      (raw === 'busy'
        ? 'busy'
        : raw === 'no-answer'
          ? 'no-answer'
          : raw === 'canceled'
            ? 'canceled'
            : raw === 'failed'
              ? 'unreachable'
              : opts.wasPreConnect
                ? 'failed'
                : 'failed');

    const reasonText = (opts.failureReason || '').trim();
    const detailSuffix =
      opts.notificationSummary && !reasonText.includes(opts.notificationSummary)
        ? ` (${opts.notificationSummary})`
        : '';

    const titleMap: Record<typeof kind, string> = {
      busy: 'Line is busy',
      unreachable: 'Number not reachable',
      'no-answer': 'No answer',
      canceled: 'Call canceled',
      failed: 'Call could not connect',
    };

    const defaultDetailMap: Record<typeof kind, string> = {
      busy: 'The recipient is currently on another call or declined the call.',
      unreachable: 'The carrier could not reach this number. Check the number and country code, or the phone may be switched off.',
      'no-answer': 'The phone rang but nobody answered.',
      canceled: 'The call was canceled before it was answered.',
      failed: raw
        ? `Call ended before answer (${raw}).`
        : 'Call could not connect to the recipient.',
    };

    return {
      kind,
      title: titleMap[kind],
      detail: `${reasonText || defaultDetailMap[kind]}${detailSuffix}`,
      phone: opts.phone,
    };
  };

  const playOutcomeAudio = (kind?: 'busy' | 'unreachable' | 'no-answer' | 'canceled' | 'failed') => {
    if (kind === 'busy') {
      playBusyTone();
    } else if (kind === 'unreachable' || kind === 'failed') {
      playUnreachableTone();
    } else {
      playHangupTone();
    }
  };

  const safeUpdateCallLog = async (
    logId: string,
    patch: Partial<Pick<CallLog, 'status' | 'durationSec' | 'scriptText' | 'estimatedCostCents'>>,
  ) => {
    if (!logId || finalizedLogIdsRef.current.has(logId)) return;
    if (patch.status === 'completed' || patch.status === 'failed') {
      finalizedLogIdsRef.current.add(logId);
    }
    const cleanPatch = { ...patch };
    if (typeof cleanPatch.scriptText === 'string') {
      cleanPatch.scriptText = cleanPatch.scriptText.trim().slice(0, 2000) || 'Live cloned-voice call';
    }
    if (typeof cleanPatch.durationSec === 'number') {
      cleanPatch.durationSec = Math.max(0, Math.min(86400, Math.floor(cleanPatch.durationSec)));
    }
    if (typeof cleanPatch.estimatedCostCents === 'number') {
      cleanPatch.estimatedCostCents = Math.max(0, Math.min(100000, Number(cleanPatch.estimatedCostCents) || 0));
    }
    await onUpdateCallLog(logId, cleanPatch);
  };

  const scheduleMulawPlayback = (mulawBase64: string, isSelfPreview: boolean) => {
    try {
      if (!isSelfPreview && speakerMutedRef.current) {
        return;
      }
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      if (!playbackCtxRef.current || playbackCtxRef.current.state === 'closed') {
        let createdCtx: AudioContext;
        try {
          createdCtx = new AudioCtx({ latencyHint: 'interactive' });
        } catch {
          createdCtx = new AudioCtx();
        }
        playbackCtxRef.current = createdCtx;
        const outputBus = createdCtx.createGain();
        outputBus.gain.setValueAtTime(1, createdCtx.currentTime);
        outputBus.connect(createdCtx.destination);
        outputBusRef.current = outputBus;
        outputRoutedViaElementRef.current = false;
        mediaSinkDestRef.current = null;

        const cGain = createdCtx.createGain();
        const callerWarmLpf = createdCtx.createBiquadFilter();
        callerWarmLpf.type = 'lowpass';
        callerWarmLpf.frequency.setValueAtTime(3650, createdCtx.currentTime);
        callerWarmLpf.Q.setValueAtTime(0.707, createdCtx.currentTime);
        const compressor = createdCtx.createDynamicsCompressor();
        compressor.threshold.setValueAtTime(-10, createdCtx.currentTime);
        compressor.knee.setValueAtTime(18, createdCtx.currentTime);
        compressor.ratio.setValueAtTime(1.8, createdCtx.currentTime);
        compressor.attack.setValueAtTime(0.004, createdCtx.currentTime);
        compressor.release.setValueAtTime(0.16, createdCtx.currentTime);
        cGain.connect(callerWarmLpf);
        callerWarmLpf.connect(compressor);
        compressor.connect(outputBus);

        const pGain = createdCtx.createGain();
        const pCompressor = createdCtx.createDynamicsCompressor();
        pCompressor.threshold.setValueAtTime(-10, createdCtx.currentTime);
        pCompressor.knee.setValueAtTime(14, createdCtx.currentTime);
        pCompressor.ratio.setValueAtTime(2.0, createdCtx.currentTime);
        pCompressor.attack.setValueAtTime(0.004, createdCtx.currentTime);
        pCompressor.release.setValueAtTime(0.14, createdCtx.currentTime);
        pGain.connect(pCompressor);
        pCompressor.connect(outputBus);

        callerGainRef.current = cGain;
        callerCompressorRef.current = compressor;
        previewGainRef.current = pGain;
        previewCompressorRef.current = pCompressor;
        nextPreviewTimeRef.current = 0;
        nextCallerTimeRef.current = 0;
        void applyPlaybackSink(true);
      }
      const ctx = playbackCtxRef.current;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      if (!outputBusRef.current) {
        const outputBus = ctx.createGain();
        outputBus.gain.setValueAtTime(1, ctx.currentTime);
        outputBus.connect(ctx.destination);
        outputBusRef.current = outputBus;
        void applyPlaybackSink(true);
      }
      if (!callerGainRef.current || !callerCompressorRef.current) {
        const cGain = ctx.createGain();
        const compressor = ctx.createDynamicsCompressor();
        compressor.threshold.setValueAtTime(-10, ctx.currentTime);
        compressor.knee.setValueAtTime(18, ctx.currentTime);
        compressor.ratio.setValueAtTime(1.8, ctx.currentTime);
        compressor.attack.setValueAtTime(0.004, ctx.currentTime);
        compressor.release.setValueAtTime(0.16, ctx.currentTime);
        cGain.connect(compressor);
        compressor.connect(outputBusRef.current);
        callerGainRef.current = cGain;
        callerCompressorRef.current = compressor;
      }
      if (!previewGainRef.current) {
        const pGain = ctx.createGain();
        pGain.connect(outputBusRef.current);
        previewGainRef.current = pGain;
      }
      syncAudioGains();

      const mulawBytes = decodeBase64ToBytes(mulawBase64);
      if (mulawBytes.length === 0) return;
      const float32 = decodeMulawBytesToFloat32(mulawBytes);
      let sumSq = 0;
      for (let i = 0; i < float32.length; i++) {
        sumSq += float32[i] * float32[i];
      }
      const audioRms = Math.sqrt(sumSq / Math.max(1, float32.length));

      const buffer = ctx.createBuffer(1, float32.length, 8000);
      buffer.getChannelData(0).set(float32);

      const isNormalLoopback = isSelfPreview && callVoiceModeRef.current === 'normal';
      const isAgentPreview = isSelfPreview && callVoiceModeRef.current === 'voice-agent';

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(isSelfPreview ? previewGainRef.current : callerGainRef.current);
      if (isSelfPreview) {
        previewSourcesRef.current.add(source);
        source.onended = () => {
          previewSourcesRef.current.delete(source);
          if (
            previewSourcesRef.current.size === 0 &&
            (!playbackCtxRef.current || nextPreviewTimeRef.current <= playbackCtxRef.current.currentTime + 0.05)
          ) {
            const tailPad = callVoiceModeRef.current === 'voice-agent' ? 240 : 320;
            const tailUntil = Date.now() + tailPad;
            if (callVoiceModeRef.current === 'voice-agent') {
              if (!speakingRef.current) {
                previewDuckUntilRef.current = tailUntil;
                speakerDuckUntilRef.current = tailUntil;
                scheduleAgentPlaybackDone(240);
              }
            } else {
              previewDuckUntilRef.current = tailUntil;
              speakerDuckUntilRef.current = tailUntil;
            }
          }
        };
      } else {
        callerSourcesRef.current.add(source);
        source.onended = () => {
          callerSourcesRef.current.delete(source);
        };
      }

      const now = ctx.currentTime;
      const timeRef = isSelfPreview ? nextPreviewTimeRef : nextCallerTimeRef;
      const trulyIdle = timeRef.current <= now - 0.04;
      const needsCatchUp = timeRef.current <= now + 0.002;
      if ((trulyIdle || needsCatchUp) && float32.length > 0) {
        // Raised-cosine de-click fade-in after silence or jitter catch-up
        const rampSamples = Math.min(
          trulyIdle ? 48 : isNormalLoopback ? 12 : 28,
          float32.length,
        );
        for (let i = 0; i < rampSamples; i++) {
          const w = 0.5 * (1 - Math.cos((Math.PI * (i + 1)) / (rampSamples + 1)));
          float32[i] *= w;
        }
        buffer.getChannelData(0).set(float32);
      }
      if (isNormalLoopback) {
        // Smooth continuous loopback for Normal call Audio Test: steady 65ms cushion & gentle drift clamp
        if (trulyIdle) {
          timeRef.current = now + 0.065;
        } else if (timeRef.current - now > 0.24) {
          timeRef.current = now + 0.08;
        } else if (needsCatchUp) {
          timeRef.current = now + 0.03;
        }
      } else if (isSelfPreview) {
        // Never clamp preview_audio queues — TTS chunks arrive faster than real-time and must play back-to-back
        if (trulyIdle) {
          timeRef.current = now + 0.045;
        } else if (needsCatchUp) {
          timeRef.current = now + 0.01;
        }
      } else if (trulyIdle) {
        // Smooth 65ms jitter cushion when starting from real silence so packet jitter never breaks words
        timeRef.current = now + 0.065;
      } else if (timeRef.current - now > 2.4) {
        // Only trim extreme network burst backlog (>2.4s) smoothly without cutting active phrases
        timeRef.current = now + 0.45;
      } else if (needsCatchUp) {
        // Minor <40ms WebSocket arrival jitter: resume smoothly
        timeRef.current = now + 0.01;
      }
      const startAt = timeRef.current;
      source.start(startAt);
      timeRef.current = startAt + buffer.duration;
      const remainingMs = Math.max(0, (timeRef.current - now) * 1000);

      if (isSelfPreview) {
        const echoPad = isAgentPreview ? 240 : 320;
        const duckUntil = Date.now() + Math.min(remainingMs + echoPad, 25000);
        previewDuckUntilRef.current = Math.max(previewDuckUntilRef.current, duckUntil);
        speakerDuckUntilRef.current = Math.max(speakerDuckUntilRef.current, duckUntil);
        if (isAgentPreview) {
          agentOrbAudioLevelRef.current = Math.max(
            agentOrbAudioLevelRef.current,
            Math.min(1, audioRms * 5.2),
          );
          if (agentPlaybackEndTimerRef.current) {
            clearTimeout(agentPlaybackEndTimerRef.current);
            agentPlaybackEndTimerRef.current = null;
          }
          if (!agentBrowserPlayingRef.current) {
            agentBrowserPlayingRef.current = true;
            sendAgentPlaybackState(true, Math.ceil(remainingMs) + 260);
          }
        }
      } else if (!speakerMutedRef.current && speakerVolumeRef.current > 0.02) {
        const nowMs = Date.now();
        if (!isCallerReturnDucked() && audioRms >= 0.03) {
          callerRmsRef.current = Math.max(callerRmsRef.current * 0.72, audioRms);
          callerLoudUntilRef.current = Math.max(callerLoudUntilRef.current, nowMs + remainingMs + 140);
        }
        if (audioRms >= 0.018) {
          if (nowMs - lastCallerTimerResetAtRef.current >= 120 || !callerTimerRef.current) {
            lastCallerTimerResetAtRef.current = nowMs;
            setCallerSpeaking(true);
            if (callerTimerRef.current) clearTimeout(callerTimerRef.current);
            callerTimerRef.current = setTimeout(() => {
              callerTimerRef.current = null;
              callerRmsRef.current = 0;
              setCallerSpeaking(false);
            }, Math.max(360, Math.round(remainingMs + 140)));
          }
        }
      }
    } catch {
      // ignore playback error
    }
  };

  const stopPreviewAudioPlayback = () => {
    for (const src of previewSourcesRef.current) {
      try {
        src.stop();
      } catch {
        // ignore
      }
    }
    previewSourcesRef.current.clear();
    nextPreviewTimeRef.current = 0;
    previewDuckUntilRef.current = 0;
    speakerDuckUntilRef.current = 0;
    if (agentPlaybackEndTimerRef.current) {
      clearTimeout(agentPlaybackEndTimerRef.current);
      agentPlaybackEndTimerRef.current = null;
    }
    if (agentBrowserPlayingRef.current) {
      agentBrowserPlayingRef.current = false;
      sendAgentPlaybackState(false, 0);
    }
  };

  const closeLiveWs = () => {
    if (liveWsRef.current) {
      try {
        liveWsRef.current.close();
      } catch {
        // ignore
      }
      liveWsRef.current = null;
    }
    stopPreviewAudioPlayback();
    stopCallerAudioPlayback();
    clearEchoGuardWindow();
    if (playbackCtxRef.current && playbackCtxRef.current.state !== 'closed') {
      void playbackCtxRef.current.close().catch(() => {});
    }
    playbackCtxRef.current = null;
    callerGainRef.current = null;
    callerCompressorRef.current = null;
    previewGainRef.current = null;
    previewCompressorRef.current = null;
    outputBusRef.current = null;
    mediaSinkDestRef.current = null;
    outputRoutedViaElementRef.current = false;
    lastAppliedSinkIdRef.current = '';
    setWsConnected(false);
    setTwilioStreamConnected(null);
    setLiveCaption('');
    sttFallbackRef.current = false;
  };

  useEffect(() => {
    if (prefillPhone) {
      setToPhone(prefillPhone);
      setContactName(prefillName || '');
      if (prefillContext) {
        setAgentCallGoal(prefillContext);
        setLoadedWhatsAppContext(prefillContext);
      }
      onClearPrefill();
    }
  }, [prefillPhone, prefillName, prefillContext, onClearPrefill]);

  useEffect(() => {
    if (acceptedIncomingCall) {
      stopOutboundRing();
      setErrorMsg('');
      setEngineNotice('');
      setActiveCall({
        logId: acceptedIncomingCall.logId,
        providerCallId: acceptedIncomingCall.providerCallId || 'local',
        mode: acceptedIncomingCall.mode,
        phase: 'connected',
        startedAt: acceptedIncomingCall.startedAt,
        phone: acceptedIncomingCall.phone,
        name: acceptedIncomingCall.name,
        accumulatedCostCents: 0,
      });
      setLastSpokenText('');
      onClearAcceptedIncoming?.();
    }
  }, [acceptedIncomingCall, onClearAcceptedIncoming]);

  useEffect(() => {
    if (!activeCall || activeCall.phase !== 'connected') {
      setElapsedSec(0);
      return;
    }
    const answeredAtMs = activeCall.startedAt;
    const syncElapsed = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - answeredAtMs) / 1000)));
    };
    syncElapsed();
    const timer = setInterval(syncElapsed, 1000);
    return () => clearInterval(timer);
  }, [activeCall?.phase, activeCall?.startedAt]);

  useEffect(() => {
    syncAudioGains();
    void applyPlaybackSink(false);
  }, [
    micSpeechDetected,
    pttHeld,
    speaking,
    echoGuardActive,
    audioRouteMode,
    selectedOutputId,
    speakerMuted,
    speakerVolume,
    echoGuardEnabled,
    activeCall?.mode,
  ]);

  useEffect(() => {
    return () => {
      stopOutboundRing();
      stopLiveMicSession();
      closeLiveWs();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (lastAudioUrl) URL.revokeObjectURL(lastAudioUrl);
    };
  }, [lastAudioUrl]);

  useEffect(() => {
    if (!showVocabDrawer) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowVocabDrawer(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showVocabDrawer]);

  const playBase64Audio = (base64: string, mimeType: string) => {
    const bytes = decodeBase64ToBytes(base64);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType || 'audio/wav' });
    const url = URL.createObjectURL(blob);
    setLastAudioUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return url;
    });
    if (audioRef.current) {
      if (callVoiceModeRef.current === 'voice-agent') {
        const preGuardUntil = Date.now() + 3200;
        previewDuckUntilRef.current = Math.max(previewDuckUntilRef.current, preGuardUntil);
        speakerDuckUntilRef.current = Math.max(speakerDuckUntilRef.current, preGuardUntil);
        agentBrowserPlayingRef.current = true;
        sendAgentPlaybackState(true, 3500);
      }
      const elScale = audioRouteModeRef.current === 'normal' ? 0.72 : audioRouteModeRef.current === 'headset' ? 0.9 : 1;
      audioRef.current.volume = Math.max(0, Math.min(1, speakerVolumeRef.current * elScale));
      audioRef.current.muted = speakerMutedRef.current;
      audioRef.current.src = url;
      void applyPlaybackSink(false).then(() => {
        void audioRef.current?.play().catch(() => {
          if (callVoiceModeRef.current === 'voice-agent') {
            speakingRef.current = false;
            setSpeaking(false);
            previewDuckUntilRef.current = 0;
            speakerDuckUntilRef.current = 0;
            agentBrowserPlayingRef.current = false;
            sendAgentPlaybackState(false, 80);
          }
        });
      });
    }
  };

  const handleSelectContact = (contactId: string) => {
    const found = contacts.find((c) => c.id === contactId);
    if (found) {
      setToPhone(found.phone);
      setContactName(found.name);
    }
  };

  const handleAiDraft = async () => {
    setErrorMsg('');
    setDrafting(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/ai/draft', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          kind: 'call-script',
          context: scriptText || `Calling ${contactName || toPhone || 'a customer'} for follow-up`,
          ownerName: workspace?.ownerName || 'the business owner',
        }),
      });
      const data = await readJsonResponse<{ draft?: string; error?: string }>(resp);
      if (!resp.ok || !data.draft) {
        throw new Error(data.error || 'Could not draft script.');
      }
      setScriptText(data.draft);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Script drafting failed.');
    } finally {
      setDrafting(false);
    }
  };

  const handleTogglePreCallVoice = async () => {
    setErrorMsg('');
    if (preCallRecording) {
      preCallRecorderRef.current?.stop();
      setPreCallRecording(false);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: buildMicAudioConstraints(selectedMicIdRef.current),
      });
      const recorder = new MediaRecorder(stream);
      preCallChunksRef.current = [];
      preCallStartedAtRef.current = Date.now();
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) preCallChunksRef.current.push(e.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(preCallChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size === 0) return;
        const base64 = await blobToBase64(blob);
        const durationSec = Math.max(1, Math.round((Date.now() - preCallStartedAtRef.current) / 1000));
        setOpeningAudio({
          base64,
          mimeType: blob.type || 'audio/webm',
          durationSec,
        });
      };
      preCallRecorderRef.current = recorder;
      recorder.start(250);
      setPreCallRecording(true);
    } catch {
      setErrorMsg('Microphone permission is required to record an opening voice greeting.');
    }
  };

  // Handle SSE call_status transitions for active outbound calls
  useEffect(() => {
    if (!lastCallStatus || !activeCall) return;
    if (handledStatusSeqRef.current === lastCallStatus.seq) return;
    if (!activeCall.providerCallId || activeCall.providerCallId !== lastCallStatus.providerCallId) return;

    if (
      lastCallStatus.status === 'ringing' &&
      lastCallStatus.carrierRinging &&
      activeCall.phase === 'connecting'
    ) {
      handledStatusSeqRef.current = lastCallStatus.seq;
      setConnectingSlowWarn(false);
      startOutboundRingIfNeeded();
      setActiveCall((prev) => (prev ? { ...prev, phase: 'ringing' } : null));
    } else if (
      lastCallStatus.status === 'active' &&
      (activeCall.phase === 'connecting' || activeCall.phase === 'ringing')
    ) {
      handledStatusSeqRef.current = lastCallStatus.seq;
      setConnectingSlowWarn(false);
      stopOutboundRing();
      setElapsedSec(0);
      setActiveCall((prev) =>
        prev ? { ...prev, phase: 'connected', startedAt: Date.now() } : null,
      );
      void safeUpdateCallLog(activeCall.logId, { status: 'active' });
      if (pendingOpeningClipRef.current) {
        const clip = pendingOpeningClipRef.current;
        pendingOpeningClipRef.current = null;
        if (activeCall.mode === 'local-preview') {
          playBase64Audio(clip.base64, clip.mimeType);
        }
      }
    } else if (lastCallStatus.status === 'completed' || lastCallStatus.status === 'failed') {
      handledStatusSeqRef.current = lastCallStatus.seq;
      setConnectingSlowWarn(false);
      clearEchoGuardWindow();
      setTwilioStreamConnected(false);
      stopOutboundRing();
      stopLiveMicSession();
      closeLiveWs();
      const wasPreConnect = activeCall.phase !== 'connected';
      const dur = activeCall.phase === 'connected' ? Math.max(1, Math.floor((Date.now() - activeCall.startedAt) / 1000)) : 0;
      void safeUpdateCallLog(activeCall.logId, {
        status: lastCallStatus.status === 'failed' ? 'failed' : 'completed',
        durationSec: dur,
      });
      if (lastCallStatus.status === 'failed' || wasPreConnect) {
        const outcome = buildCallOutcomeInfo({
          failureKind: lastCallStatus.failureKind,
          failureReason: lastCallStatus.failureReason,
          rawStatus: lastCallStatus.rawStatus,
          sipCode: lastCallStatus.sipCode,
          wasPreConnect,
          phone: activeCall.phone,
        });
        playOutcomeAudio(outcome.kind);
        setCallOutcomeAlert(outcome);
        setErrorMsg(outcome.detail);
      } else {
        playHangupTone();
      }
      pendingOpeningClipRef.current = null;
      activeCallRef.current = null;
      setActiveCall(null);
      setConversionDelayMs(null);
      setLastSpokenText('');
      setEngineNotice('');
    }
  }, [lastCallStatus, activeCall]);

  // Poll carrier call status during connecting/ringing (1.2s) and connected PSTN calls (4s) so carrier status & hangups never go stale
  useEffect(() => {
    if (!activeCall) return;

    if (activeCall.mode === 'local-preview') {
      if (activeCall.phase !== 'ringing') return;
      const previewTimer = setTimeout(() => {
        stopOutboundRing();
        setElapsedSec(0);
        setActiveCall((prev) =>
          prev ? { ...prev, phase: 'connected', startedAt: Date.now() } : null,
        );
        if (pendingOpeningClipRef.current) {
          const clip = pendingOpeningClipRef.current;
          pendingOpeningClipRef.current = null;
          playBase64Audio(clip.base64, clip.mimeType);
        }
      }, 2200);
      return () => clearTimeout(previewTimer);
    }

    if (!activeCall.providerCallId || activeCall.providerCallId === 'local') return;

    let cancelled = false;
    consecutiveTerminalPollsRef.current = 0;
    const pollStatus = async () => {
      const call = activeCallRef.current;
      if (!call || cancelled) return;
      try {
        const token = await getToken();
        const resp = await fetch(`/api/calls/${encodeURIComponent(call.providerCallId)}/status?live=1`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!resp.ok || cancelled) return;
        const data = await readJsonResponse<{
          status?: string;
          rawStatus?: string;
          carrierRinging?: boolean;
          answeredAt?: number;
          sipCode?: string;
          failureKind?: 'busy' | 'unreachable' | 'no-answer' | 'canceled' | 'failed';
          failureReason?: string;
          duration?: number;
          streamConnected?: boolean;
          notificationSummary?: string;
        }>(resp);
        if (cancelled) return;

        if (data.streamConnected) {
          setTwilioStreamConnected(true);
          if (!data.notificationSummary) {
            setEngineNotice((prev) =>
              prev.startsWith('Speech queued') ||
              prev.startsWith('Keypad press queued') ||
              prev.startsWith('Call Server') ||
              prev.startsWith('Twilio notice')
                ? ''
                : prev,
            );
          }
        }
        if (data.notificationSummary) {
          setEngineNotice(data.notificationSummary);
        }

        if (
          data.status === 'ringing' &&
          (data.carrierRinging || data.rawStatus === 'ringing') &&
          call.phase === 'connecting'
        ) {
          consecutiveTerminalPollsRef.current = 0;
          setConnectingSlowWarn(false);
          startOutboundRingIfNeeded();
          setActiveCall((prev) => (prev ? { ...prev, phase: 'ringing' } : null));
        } else if (
          data.status === 'active' &&
          (call.phase === 'connecting' || call.phase === 'ringing')
        ) {
          consecutiveTerminalPollsRef.current = 0;
          setConnectingSlowWarn(false);
          stopOutboundRing();
          setElapsedSec(0);
          setActiveCall((prev) =>
            prev ? { ...prev, phase: 'connected', startedAt: Date.now() } : null,
          );
          await safeUpdateCallLog(call.logId, { status: 'active' });
          pendingOpeningClipRef.current = null;
        } else if (data.rawStatus === 'lookup-pending') {
          consecutiveTerminalPollsRef.current = 0;
        } else if (data.status === 'completed' || data.status === 'failed') {
          const isAmbiguousStatus =
            !data.rawStatus ||
            data.rawStatus === 'not-found' ||
            data.rawStatus.startsWith('http-');
          consecutiveTerminalPollsRef.current += 1;
          if (isAmbiguousStatus && consecutiveTerminalPollsRef.current < 3) {
            return;
          }
          setConnectingSlowWarn(false);
          stopOutboundRing();
          stopLiveMicSession();
          closeLiveWs();
          const wasPreConnect = call.phase !== 'connected';
          const computedDur =
            typeof data.duration === 'number' && data.duration > 0
              ? data.duration
              : call.phase === 'connected'
                ? Math.max(1, Math.floor((Date.now() - call.startedAt) / 1000))
                : 0;
          await safeUpdateCallLog(call.logId, {
            status: data.status === 'failed' ? 'failed' : 'completed',
            durationSec: computedDur,
          });
          if (data.status === 'failed' || wasPreConnect) {
            const outcome = buildCallOutcomeInfo({
              failureKind: data.failureKind,
              failureReason: data.failureReason,
              rawStatus: data.rawStatus,
              sipCode: data.sipCode,
              notificationSummary: data.notificationSummary,
              wasPreConnect,
              phone: call.phone,
            });
            playOutcomeAudio(outcome.kind);
            setCallOutcomeAlert(outcome);
            setErrorMsg(outcome.detail);
          } else {
            playHangupTone();
            const detailSuffix = data.notificationSummary ? ` — ${data.notificationSummary}` : '';
            setErrorMsg(
              data.rawStatus && data.rawStatus !== 'completed'
                ? `Call ended (${data.rawStatus}).${detailSuffix}`
                : `Call ended on server.${detailSuffix}`,
            );
          }
          pendingOpeningClipRef.current = null;
          activeCallRef.current = null;
          setActiveCall(null);
          setLastSpokenText('');
        } else {
          consecutiveTerminalPollsRef.current = 0;
        }
      } catch {
        // Retry next tick
      }
    };

    const isPreConnect = activeCall.phase === 'connecting' || activeCall.phase === 'ringing';
    const intervalMs = isPreConnect ? 1200 : 4000;
    const quickInitialTimer =
      activeCall.phase === 'connecting'
        ? setTimeout(() => {
            void pollStatus();
          }, 550)
        : null;
    const interval = setInterval(() => {
      void pollStatus();
    }, intervalMs);
    return () => {
      cancelled = true;
      if (quickInitialTimer) clearTimeout(quickInitialTimer);
      clearInterval(interval);
    };
  }, [activeCall?.logId, activeCall?.phase, activeCall?.mode, activeCall?.providerCallId, getToken]);

  // Unreachable route watchdog: if a real PSTN call stays stuck in "connecting" without carrier ever confirming "ringing"
  useEffect(() => {
    if (!activeCall || activeCall.mode !== 'pstn' || activeCall.phase !== 'connecting') {
      setConnectingSlowWarn(false);
      return;
    }

    const callId = activeCall.providerCallId;
    const logId = activeCall.logId;
    const phone = activeCall.phone;

    const warnTimer = setTimeout(() => {
      const cur = activeCallRef.current;
      if (cur && cur.providerCallId === callId && cur.phase === 'connecting') {
        setConnectingSlowWarn(true);
      }
    }, 12000);

    const timeoutTimer = setTimeout(() => {
      const cur = activeCallRef.current;
      if (!cur || cur.providerCallId !== callId || cur.phase !== 'connecting') return;
      setConnectingSlowWarn(false);
      stopOutboundRing();
      stopLiveMicSession();
      closeLiveWs();
      playUnreachableTone();
      pendingOpeningClipRef.current = null;
      activeCallRef.current = null;
      setActiveCall(null);
      setConversionDelayMs(null);
      setLastSpokenText('');
      setEngineNotice('');
      const detail =
        'The carrier could not ring this number. Check the digits and country code, or the phone may be switched off / out of coverage.';
      setCallOutcomeAlert({
        kind: 'unreachable',
        title: 'Number not reachable',
        detail,
        phone,
      });
      setErrorMsg(detail);
      void safeUpdateCallLog(logId, { status: 'failed', durationSec: 0 });
      if (callId && callId !== 'local') {
        void getToken()
          .then((token) =>
            fetch(`/api/calls/${encodeURIComponent(callId)}/hangup`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}` },
            }),
          )
          .catch(() => {});
      }
    }, 25000);

    return () => {
      clearTimeout(warnTimer);
      clearTimeout(timeoutTimer);
    };
  }, [activeCall?.providerCallId, activeCall?.phase, activeCall?.mode, activeCall?.logId, activeCall?.phone, getToken]);

  // Open two-way live WebSocket as soon as call connects (with automatic reconnect if dropped)
  useEffect(() => {
    if (!activeCall || activeCall.phase !== 'connected') {
      closeLiveWs();
      return;
    }

    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const callSid = activeCall.providerCallId || 'local';
    const callMode = activeCall.mode;

    const scheduleReconnect = () => {
      if (cancelled || reconnectTimer) return;
      const current = activeCallRef.current;
      if (!current || current.phase !== 'connected') return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!cancelled && activeCallRef.current?.phase === 'connected') {
          void openWs();
        }
      }, 1200);
    };

    const openWs = async () => {
      try {
        const token = await getToken();
        if (cancelled) return;
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const modeChoice = callVoiceModeRef.current;
        const agentChoice = selectedCallAgentRef.current;
        const isNormalCall = modeChoice === 'normal';
        const isAgentCall = modeChoice === 'voice-agent' && Boolean(agentChoice);
        const effectiveEngine: LiveSpeechEngine | 'agent-autonomous' | 'direct-passthrough' =
          isNormalCall
            ? 'direct-passthrough'
            : isAgentCall
              ? 'agent-autonomous'
              : liveEngineRef.current;
        const effectiveVoiceProvider = isNormalCall
          ? 'direct-mic'
          : isAgentCall && agentChoice && agentChoice.voiceEngine !== 'cloned-voice'
            ? 'deepgram-aura'
            : workspaceRef.current?.voiceProvider || '';
        const effectiveVoiceId = isNormalCall
          ? ''
          : effectiveVoiceProvider === 'deepgram-aura'
            ? agentChoice?.auraVoiceModel || 'aura-2-thalia-en'
            : workspaceRef.current?.voiceId || '';
        const effectiveSttProvider =
          isAgentCall && agentChoice?.sttProvider
            ? agentChoice.sttProvider
            : sttProviderRef.current;
        const mergedAgentInstructions =
          isAgentCall && agentChoice
            ? agentCallGoalRef.current.trim()
              ? `Primary goal for this call: ${agentCallGoalRef.current.trim()}\n\n${agentChoice.instructions}`
              : agentChoice.instructions
            : '';
        const agentConfigPayload =
          isAgentCall && agentChoice
            ? {
                id: agentChoice.id,
                name: agentChoice.name,
                role: agentChoice.role,
                greeting: agentGreetingRef.current.trim() || agentChoice.greeting,
                instructions: mergedAgentInstructions,
                language: agentChoice.language,
                sttProvider: agentChoice.sttProvider || 'deepgram',
                voiceEngine: agentChoice.voiceEngine || 'deepgram-aura',
                auraVoiceModel: agentChoice.auraVoiceModel || 'aura-2-thalia-en',
                voiceProvider:
                  agentChoice.voiceEngine === 'cloned-voice' ? workspaceRef.current?.voiceProvider : undefined,
                voiceId:
                  agentChoice.voiceEngine === 'cloned-voice' ? workspaceRef.current?.voiceId : undefined,
                baseVoiceName: workspaceRef.current?.baseVoiceName || 'Charon',
                interruptionsEnabled: agentChoice.interruptionsEnabled ?? true,
                silenceTimeoutSec: agentChoice.silenceTimeoutSec ?? 1.0,
                speakingSpeed: agentChoice.speakingSpeed || 'normal',
                voiceTone: agentChoice.voiceTone || 'warm',
                transferPhone: agentChoice.transferPhone || '',
                autoTransferEnabled: Boolean(agentChoice.autoTransferEnabled),
                scheduleMode: agentChoice.scheduleMode || 'always',
                timezone: agentChoice.timezone || 'America/New_York',
                businessHoursStart: agentChoice.businessHoursStart || '09:00',
                businessHoursEnd: agentChoice.businessHoursEnd || '18:00',
                businessDays: agentChoice.businessDays || [1, 2, 3, 4, 5],
                afterHoursGreeting: agentChoice.afterHoursGreeting || '',
                knowledge: agentChoice.knowledge.map((k) => ({ label: k.label, detail: k.detail })),
                apiTools: (agentChoice.apiTools || []).filter((t) => t.enabled !== false),
                announceAi: agentSafety?.announceAi ?? true,
              }
            : null;

        const params = new URLSearchParams({
          token,
          callSid,
          engine: effectiveEngine,
          voiceProvider: effectiveVoiceProvider,
          voiceId: effectiveVoiceId,
          baseVoiceName: workspaceRef.current?.baseVoiceName || 'Charon',
          mode: callMode,
          sttProvider: effectiveSttProvider,
          sttLanguage: sttLanguageRef.current,
          micControlMode: isNormalCall || isAgentCall ? 'auto' : micControlModeRef.current,
        });
        const ws = new WebSocket(`${proto}//${window.location.host}/api/calls/live-ws?${params.toString()}`);
        liveWsRef.current = ws;

        ws.onopen = () => {
          if (cancelled) {
            ws.close();
            return;
          }
          setWsConnected(true);
          ws.send(
            JSON.stringify({
              type: 'config',
              engine: effectiveEngine,
              voiceProvider: effectiveVoiceProvider,
              voiceId: effectiveVoiceId,
              stylePrompt: isNormalCall || isAgentCall ? '' : workspaceRef.current?.voiceStylePrompt || '',
              baseVoiceName: workspaceRef.current?.baseVoiceName || 'Charon',
              monitorSelf: isNormalCall
                ? headsetModeRef.current || monitorSelfPstnRef.current
                : callMode === 'local-preview' || isAgentCall || monitorSelfPstnRef.current,
              echoGuardEnabled:
                !isNormalCall && !isAgentCall && callMode === 'pstn' && !headsetModeRef.current && echoGuardEnabledRef.current,
              s2sNoiseIsolation: s2sNoiseIsolationRef.current,
              sttProvider: effectiveSttProvider,
              sttLanguage: sttLanguageRef.current,
              micControlMode: isNormalCall || isAgentCall ? 'auto' : micControlModeRef.current,
              keyterms: collectSttKeyterms(),
              agentConfig: agentConfigPayload,
            }),
          );
          if (isAgentCall && agentBrowserPlayingRef.current) {
            try {
              ws.send(JSON.stringify({ type: 'agent_playback_state', playing: true, tailMs: 3500 }));
            } catch {
              // ignore
            }
          }
          const pendingMic = micStreamSessionRef.current?.pendingWsChunks;
          if (pendingMic && pendingMic.length > 0) {
            const canFlushPendingMic =
              !micMutedRef.current &&
              (isNormalCall
                ? true
                : isAgentCall
                  ? callMode === 'local-preview' &&
                    !agentBrowserPlayingRef.current &&
                    Date.now() >= previewDuckUntilRef.current
                  : (micControlModeRef.current === 'auto' || pttHeldRef.current) &&
                    (effectiveEngine === 'streaming-stt-tts' || effectiveEngine === 'rvc-stream'));
            if (canFlushPendingMic) {
              const msgType = effectiveEngine === 'rvc-stream' ? 'rvc_pcm16' : 'mic_pcm16';
              while (pendingMic.length > 0) {
                const chunk = pendingMic.shift();
                if (chunk && chunk.byteLength > 0) {
                  sendPcmFrameToLiveWs(ws, msgType, chunk);
                }
              }
            } else {
              pendingMic.length = 0;
            }
          }
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data as string) as {
              type?: string;
              status?: string;
              text?: string;
              message?: string;
              provider?: string;
              deepgramTier?: 'flux' | 'nova-3' | 'nova-2';
              deepgramConfigured?: boolean;
              assemblyaiConfigured?: boolean;
              sttProvider?: 'deepgram' | 'assemblyai';
              assemblyaiModel?: string;
              binaryPcmSupported?: boolean;
              model?: string;
              usedFallbackModel?: boolean;
              mulawBase64?: string;
              estimatedCostCents?: number;
              twilioStreamConnected?: boolean;
              connected?: boolean;
              digits?: string;
              aborted?: boolean;
              audioDurationMs?: number;
              pacerRemainingMs?: number;
              delayMs?: number;
              muted?: boolean;
              sttLanguage?: string;
              keytermCount?: number;
            };
            if (msg.type === 'agent_transcript' && msg.text) {
              const speaker = (msg as { speaker?: 'caller' | 'agent' }).speaker === 'caller' ? 'caller' : 'agent';
              setAgentLiveTurns((prev) => [...prev.slice(-11), { speaker, text: msg.text! }]);
              if (speaker === 'agent') {
                setAgentThinking(false);
                setLastSpokenText(msg.text);
              }
            } else if (msg.type === 'agent_thinking') {
              setAgentThinking(true);
            } else if (msg.type === 'ready') {
              binaryPcmSupportedRef.current = Boolean(msg.binaryPcmSupported);
              if (typeof msg.deepgramConfigured === 'boolean') {
                deepgramConfiguredRef.current = msg.deepgramConfigured;
              }
              if (typeof msg.assemblyaiConfigured === 'boolean') {
                assemblyaiConfiguredRef.current = msg.assemblyaiConfigured;
              }
              if (typeof msg.twilioStreamConnected === 'boolean') {
                setTwilioStreamConnected(msg.twilioStreamConnected);
              }
            } else if (msg.type === 'stt_ready') {
              sttFallbackRef.current = false;
              if (msg.provider === 'gemini-live') {
                setSttConfigStatus('Gemini 4 Live · Real-time');
              } else if (msg.provider === 'assemblyai') {
                assemblyaiConfiguredRef.current = true;
                setSttConfigStatus('AssemblyAI 3.7 · Multi');
              } else if (typeof msg.provider === 'string' && msg.provider.startsWith('deepgram-')) {
                deepgramConfiguredRef.current = true;
                const tierLabel =
                  msg.deepgramTier === 'flux'
                    ? 'Relaytone Turbo Flux'
                    : msg.deepgramTier === 'nova-3'
                      ? 'Relaytone Turbo v3'
                      : msg.deepgramTier === 'nova-2'
                        ? 'Relaytone Turbo v2'
                        : 'Relaytone Turbo';
                setSttConfigStatus(`${tierLabel} · ${sttLanguageRef.current}`);
              } else {
                setSttConfigStatus(`Relaytone Live · ${sttLanguageRef.current}`);
              }
            } else if (msg.type === 'stt_reconfigured') {
              const langLabel = msg.sttLanguage || sttLanguageRef.current;
              const termCount = typeof msg.keytermCount === 'number' ? msg.keytermCount : 0;
              const providerLabel =
                msg.sttProvider === 'assemblyai' ? 'AssemblyAI' : 'Relaytone Turbo';
              setSttConfigStatus(`${providerLabel} · ${langLabel} · ${termCount} hints`);
            } else if (msg.type === 'rvc_connecting') {
              setEngineNotice('Warming up voice conversion worker...');
            } else if (msg.type === 'rvc_ready') {
              setEngineNotice((prev) =>
                prev.includes('Warming up voice conversion') ? '' : prev,
              );
            } else if (msg.type === 'conversion_metrics') {
              if (typeof msg.delayMs === 'number' && Number.isFinite(msg.delayMs)) {
                setConversionDelayMs(Math.round(msg.delayMs));
              }
            } else if (msg.type === 'conversion_failed') {
              micMutedRef.current = true;
              setMicMuted(true);
              setPttHeld(false);
              pttHeldRef.current = false;
              setMicSpeechDetected(false);
              micSpeechDetectedRef.current = false;
              setMicLevel(0);
              const session = micStreamSessionRef.current;
              if (session?.active) {
                session.speechDetected = false;
                session.wasPttHeld = false;
                session.pttTailUntil = 0;
                session.consecutiveVoiceFrames = 0;
                session.utteranceChunks = [];
                session.preRoll = [];
                session.pendingWsChunks = [];
                session.stream.getAudioTracks().forEach((t) => {
                  t.enabled = false;
                });
              }
              notifyMicActivity(false);
              syncAudioGains();
              setErrorMsg(
                msg.message ||
                  'Voice conversion failed — your microphone has been muted so raw voice audio is never sent.',
              );
            } else if (msg.type === 'twilio_stream_status' && typeof msg.connected === 'boolean') {
              setTwilioStreamConnected(msg.connected);
              if (msg.connected) {
                setEngineNotice((prev) =>
                  prev.startsWith('Speech queued') ||
                  prev.startsWith('Keypad press queued') ||
                  prev.startsWith('Call Server') ||
                  prev.startsWith('Twilio notice')
                    ? ''
                    : prev,
                );
              }
            } else if (msg.type === 'caller_audio' && msg.mulawBase64) {
              scheduleMulawPlayback(msg.mulawBase64, false);
            } else if (msg.type === 'preview_audio' && msg.mulawBase64) {
              scheduleMulawPlayback(msg.mulawBase64, true);
            } else if (msg.type === 'interim_transcript' && typeof msg.text === 'string') {
              setLiveCaption(msg.text);
              if (callVoiceModeRef.current === 'voice-agent' && msg.text) {
                agentOrbAudioLevelRef.current = Math.max(agentOrbAudioLevelRef.current, 0.38);
              }
            } else if (msg.type === 'synthesizing') {
              setAgentThinking(false);
              speakingRef.current = true;
              setSpeaking(true);
              if (
                callVoiceModeRef.current === 'voice-agent' &&
                activeCallRef.current?.mode === 'local-preview'
              ) {
                const preDuck = Date.now() + 1400;
                previewDuckUntilRef.current = Math.max(previewDuckUntilRef.current, preDuck);
                speakerDuckUntilRef.current = Math.max(speakerDuckUntilRef.current, preDuck);
                agentBrowserPlayingRef.current = true;
                sendAgentPlaybackState(true, 2400);
                if (speakingSafetyTimerRef.current) {
                  clearTimeout(speakingSafetyTimerRef.current);
                }
                speakingSafetyTimerRef.current = setTimeout(() => {
                  speakingSafetyTimerRef.current = null;
                  if (callVoiceModeRef.current === 'voice-agent') {
                    setAgentThinking(false);
                    speakingRef.current = false;
                    setSpeaking(false);
                    scheduleAgentPlaybackDone(180);
                  }
                }, 9000);
              } else if (
                !headsetModeRef.current &&
                (activeCallRef.current?.mode === 'local-preview' || monitorSelfPstnRef.current)
              ) {
                const preDuck = Date.now() + 8000;
                previewDuckUntilRef.current = Math.max(previewDuckUntilRef.current, preDuck);
                speakerDuckUntilRef.current = Math.max(speakerDuckUntilRef.current, preDuck);
              }
              if (activeCallRef.current?.mode === 'pstn') {
                triggerEchoGuardWindow(700);
              } else {
                syncAudioGains();
              }
            } else if (msg.type === 'barge_in_ack') {
              if (speakingSafetyTimerRef.current) {
                clearTimeout(speakingSafetyTimerRef.current);
                speakingSafetyTimerRef.current = null;
              }
              if (callVoiceModeRef.current === 'voice-agent') {
                setAgentThinking(false);
                previewSourcesRef.current.forEach((src) => {
                  try {
                    src.stop();
                  } catch {
                    // ignore
                  }
                });
                previewSourcesRef.current.clear();
                nextPreviewTimeRef.current = 0;
                previewDuckUntilRef.current = 0;
                speakerDuckUntilRef.current = 0;
                agentBrowserPlayingRef.current = false;
                sendAgentPlaybackState(false, 0);
              }
              speakingRef.current = false;
              setSpeaking(false);
              setLiveCaption('');
              clearEchoGuardWindow();
            } else if (msg.type === 'agent_takeover_ack') {
              setAgentThinking(false);
              setAgentTakenOver(true);
              setAgentEscalationNotice(
                'Human takeover active — AI Agent is paused and your microphone is live on this call.',
              );
            } else if (msg.type === 'spoken') {
              if (speakingSafetyTimerRef.current) {
                clearTimeout(speakingSafetyTimerRef.current);
                speakingSafetyTimerRef.current = null;
              }
              setAgentThinking(false);
              speakingRef.current = false;
              setSpeaking(false);
              setLiveCaption('');
              if (
                callVoiceModeRef.current === 'voice-agent' &&
                activeCallRef.current?.mode === 'local-preview'
              ) {
                if (msg.aborted && previewSourcesRef.current.size === 0) {
                  previewDuckUntilRef.current = 0;
                  speakerDuckUntilRef.current = 0;
                  agentBrowserPlayingRef.current = false;
                  sendAgentPlaybackState(false, 0);
                } else if (!msg.aborted) {
                  const remainingPreviewMs =
                    playbackCtxRef.current && nextPreviewTimeRef.current > playbackCtxRef.current.currentTime
                      ? (nextPreviewTimeRef.current - playbackCtxRef.current.currentTime) * 1000
                      : 0;
                  const padMs = 240;
                  const tailMs = Math.max(padMs, Math.min(remainingPreviewMs + padMs, 20000));
                  const duckUntil = Date.now() + tailMs;
                  // Anchor tightly to real remaining WebAudio playback + brief acoustic decay
                  previewDuckUntilRef.current = duckUntil;
                  speakerDuckUntilRef.current = duckUntil;
                  scheduleAgentPlaybackDone(Math.max(180, Math.round(remainingPreviewMs) + padMs));
                }
              } else if (
                !headsetModeRef.current &&
                (activeCallRef.current?.mode === 'local-preview' || monitorSelfPstnRef.current)
              ) {
                if (msg.aborted && previewSourcesRef.current.size === 0) {
                  previewDuckUntilRef.current = 0;
                  speakerDuckUntilRef.current = 0;
                } else if (!msg.aborted) {
                  const remainingPreviewMs =
                    playbackCtxRef.current && nextPreviewTimeRef.current > playbackCtxRef.current.currentTime
                      ? (nextPreviewTimeRef.current - playbackCtxRef.current.currentTime) * 1000
                      : 0;
                  const padMs = 320;
                  const tailMs = Math.max(padMs, Math.min(remainingPreviewMs + padMs, 25000));
                  const duckUntil = Date.now() + tailMs;
                  previewDuckUntilRef.current = duckUntil;
                  speakerDuckUntilRef.current = duckUntil;
                }
              }
              if (!msg.aborted && activeCallRef.current?.mode === 'pstn') {
                const guardMs =
                  typeof msg.pacerRemainingMs === 'number' && msg.pacerRemainingMs > 0
                    ? msg.pacerRemainingMs + 280
                    : Math.max(280, (msg.audioDurationMs || 300) + 280);
                triggerEchoGuardWindow(guardMs);
              } else {
                syncAudioGains();
              }
              if (!msg.aborted && msg.provider === 'elevenlabs-s2s') {
                if (msg.usedFallbackModel) {
                  setEngineNotice(
                    'Voice Changer v2 was unavailable; using legacy English STS v2 fallback.',
                  );
                } else {
                  setEngineNotice((prev) =>
                    prev.startsWith('Voice Changer v2 was unavailable') ? '' : prev,
                  );
                }
              } else if (
                !msg.aborted &&
                (msg.provider === 'gemini-voice-design' || msg.provider === 'deepgram-aura') &&
                workspaceRef.current?.voiceId &&
                workspaceRef.current?.voiceProvider &&
                workspaceRef.current.voiceProvider !== 'gemini-voice-design'
              ) {
                setEngineNotice(
                  `Cloned voice (${workspaceRef.current.voiceName || workspaceRef.current.voiceProvider}) was not used for that phrase; spoke with default voice (${msg.provider}) instead.`,
                );
              }
              if (!msg.aborted && msg.text) {
                setLastSpokenText(msg.text);
                const call = activeCallRef.current;
                if (call) {
                  const nextCost = Number(
                    (call.accumulatedCostCents + (msg.estimatedCostCents || 0)).toFixed(3),
                  );
                  setActiveCall((prev) => (prev ? { ...prev, accumulatedCostCents: nextCost } : null));
                  void safeUpdateCallLog(call.logId, {
                    scriptText: msg.text || call.name || 'Live voice call',
                    estimatedCostCents: nextCost,
                  });
                }
              }
            } else if (msg.type === 'call_ended') {
              if (speakingSafetyTimerRef.current) {
                clearTimeout(speakingSafetyTimerRef.current);
                speakingSafetyTimerRef.current = null;
              }
              cancelled = true;
              speakingRef.current = false;
              setSpeaking(false);
              clearEchoGuardWindow();
              setTwilioStreamConnected(false);
              stopOutboundRing();
              stopLiveMicSession();
              const call = activeCallRef.current;
              activeCallRef.current = null;
              closeLiveWs();
              playHangupTone();
              if (call) {
                const dur = Math.max(1, Math.floor((Date.now() - call.startedAt) / 1000));
                void safeUpdateCallLog(call.logId, {
                  status: msg.status === 'failed' ? 'failed' : 'completed',
                  durationSec: dur,
                });
              }
              if (msg.message) setErrorMsg(msg.message);
              pendingOpeningClipRef.current = null;
              setActiveCall(null);
              setConversionDelayMs(null);
              setLastSpokenText('');
              setEngineNotice('');
            } else if (msg.type === 'stt_fallback') {
              sttFallbackRef.current = true;
              if (msg.message) setEngineNotice(msg.message);
            } else if (msg.type === 'dtmf_sent') {
              setSendingDtmf(false);
            } else if (msg.type === 'engine_notice' && typeof msg.message === 'string') {
              setEngineNotice(msg.message);
            } else if (msg.type === 'error' && msg.message) {
              if (speakingSafetyTimerRef.current) {
                clearTimeout(speakingSafetyTimerRef.current);
                speakingSafetyTimerRef.current = null;
              }
              speakingRef.current = false;
              setSpeaking(false);
              if (previewSourcesRef.current.size === 0) {
                previewDuckUntilRef.current = 0;
                speakerDuckUntilRef.current = 0;
              }
              clearEchoGuardWindow();
              setSendingDtmf(false);
              setErrorMsg(msg.message);
            }
          } catch {
            // ignore malformed WS frame
          }
        };

        ws.onclose = () => {
          if (speakingSafetyTimerRef.current) {
            clearTimeout(speakingSafetyTimerRef.current);
            speakingSafetyTimerRef.current = null;
          }
          speakingRef.current = false;
          setSpeaking(false);
          clearEchoGuardWindow();
          setWsConnected(false);
          if (liveWsRef.current === ws) liveWsRef.current = null;
          scheduleReconnect();
        };
      } catch {
        setWsConnected(false);
        scheduleReconnect();
      }
    };

    void openWs();
    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      closeLiveWs();
    };
  }, [activeCall?.logId, activeCall?.phase, getToken]);

  const handleStartCall = async () => {
    setErrorMsg('');
    setEngineNotice('');
    const targetPhone = toPhone.trim();
    if (!targetPhone && !previewOnly) {
      setErrorMsg('Enter a recipient phone number to call.');
      return;
    }
    const dialPhone = targetPhone || 'Audio Test';
    unlockAudio();
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx && (!preWarmedCaptureCtxRef.current || preWarmedCaptureCtxRef.current.state === 'closed')) {
        try {
          preWarmedCaptureCtxRef.current = new AudioCtx({ latencyHint: 'interactive' });
        } catch {
          preWarmedCaptureCtxRef.current = new AudioCtx();
        }
      }
      if (preWarmedCaptureCtxRef.current?.state === 'suspended') {
        void preWarmedCaptureCtxRef.current.resume().catch(() => {});
      }
    } catch {
      // ignore
    }
    stopOutboundRing();
    setCallOutcomeAlert(null);
    setConnectingSlowWarn(false);
    setCalling(true);

    const isAutonomousRealAgentCall =
      !previewOnly && callVoiceMode === 'voice-agent' && Boolean(selectedCallAgent);
    if (!isAutonomousRealAgentCall && !preWarmedStreamRef.current && navigator.mediaDevices?.getUserMedia) {
      void navigator.mediaDevices
        .getUserMedia({
          audio: buildMicAudioConstraints(selectedMicIdRef.current),
        })
        .then((stream) => {
          preWarmedStreamRef.current = stream;
        })
        .catch(() => {});
    }

    try {
      const token = await getToken();
      const targetCarrier: 'signalwire' = 'signalwire';
      const wsPhone = (workspace?.phoneNumber || '').trim();
      const wsOwnedRecord = wsPhone
        ? ownedNumbers.find((n) => n.status === 'active' && n.phoneNumber === wsPhone && n.telephonyProvider === 'signalwire')
        : undefined;
      const carrierOwned = ownedNumbers.find(
        (n) => n.status === 'active' && n.telephonyProvider === 'signalwire',
      );
      const effectiveFromNumber =
        wsOwnedRecord?.phoneNumber || carrierOwned?.phoneNumber || undefined;
      const usingNormalMode = callVoiceMode === 'normal';
      const usingAgentMode = callVoiceMode === 'voice-agent' && Boolean(selectedCallAgent);
      const effectiveOpeningGreeting = usingNormalMode
        ? ''
        : usingAgentMode
          ? agentGreeting.trim() || selectedCallAgent?.greeting || ''
          : scriptText.trim();
      setAgentLiveTurns(
        usingAgentMode && effectiveOpeningGreeting
          ? [{ speaker: 'agent', text: effectiveOpeningGreeting }]
          : [],
      );
      setAgentThinking(false);
      agentOrbAudioLevelRef.current = 0;
      const effectiveVoiceProvider = usingNormalMode
        ? 'direct-mic'
        : usingAgentMode && selectedCallAgent?.voiceEngine !== 'cloned-voice'
          ? 'deepgram-aura'
          : workspace?.voiceProvider;
      const effectiveVoiceId = usingNormalMode
        ? ''
        : effectiveVoiceProvider === 'deepgram-aura'
          ? selectedCallAgent?.auraVoiceModel || 'aura-2-thalia-en'
          : workspace?.voiceId;
      const mergedAgentInstructions =
        usingAgentMode && selectedCallAgent
          ? agentCallGoal.trim()
            ? `Primary goal for this call: ${agentCallGoal.trim()}\n\n${selectedCallAgent.instructions}`
            : selectedCallAgent.instructions
          : '';
      const agentPayload = usingAgentMode && selectedCallAgent
        ? {
            id: selectedCallAgent.id,
            name: selectedCallAgent.name,
            role: selectedCallAgent.role,
            greeting: effectiveOpeningGreeting || selectedCallAgent.greeting,
            instructions: mergedAgentInstructions,
            language: selectedCallAgent.language,
            sttProvider: selectedCallAgent.sttProvider || 'deepgram',
            voiceEngine: selectedCallAgent.voiceEngine || 'deepgram-aura',
            auraVoiceModel: selectedCallAgent.auraVoiceModel || 'aura-2-thalia-en',
            voiceProvider:
              selectedCallAgent.voiceEngine === 'cloned-voice' ? workspace?.voiceProvider : undefined,
            voiceId:
              selectedCallAgent.voiceEngine === 'cloned-voice' ? workspace?.voiceId : undefined,
            baseVoiceName: workspace?.baseVoiceName || 'Charon',
            interruptionsEnabled: selectedCallAgent.interruptionsEnabled ?? true,
            silenceTimeoutSec: selectedCallAgent.silenceTimeoutSec ?? 1.0,
            speakingSpeed: selectedCallAgent.speakingSpeed || 'normal',
            voiceTone: selectedCallAgent.voiceTone || 'warm',
            transferPhone: selectedCallAgent.transferPhone || '',
            autoTransferEnabled: Boolean(selectedCallAgent.autoTransferEnabled),
            scheduleMode: selectedCallAgent.scheduleMode || 'always',
            timezone: selectedCallAgent.timezone || 'America/New_York',
            businessHoursStart: selectedCallAgent.businessHoursStart || '09:00',
            businessHoursEnd: selectedCallAgent.businessHoursEnd || '18:00',
            businessDays: selectedCallAgent.businessDays || [1, 2, 3, 4, 5],
            afterHoursGreeting: selectedCallAgent.afterHoursGreeting || '',
            knowledge: selectedCallAgent.knowledge.map((k) => ({ label: k.label, detail: k.detail })),
            apiTools: (selectedCallAgent.apiTools || []).filter((t) => t.enabled !== false),
            announceAi: agentSafety?.announceAi ?? true,
          }
        : undefined;

      const resp = await fetch('/api/calls/outbound', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          toPhone: dialPhone,
          fromNumber: effectiveFromNumber,
          voiceMode: usingNormalMode
            ? 'normal-direct'
            : usingAgentMode
              ? 'scripted-tts'
              : 'cloned-live',
          scriptText: effectiveOpeningGreeting,
          audioBase64: usingNormalMode || usingAgentMode ? undefined : openingAudio?.base64,
          mimeType: usingNormalMode || usingAgentMode ? undefined : openingAudio?.mimeType,
          telephonyProvider: targetCarrier,
          voiceProvider: effectiveVoiceProvider,
          voiceId: effectiveVoiceId,
          stylePrompt: usingNormalMode || usingAgentMode ? undefined : workspace?.voiceStylePrompt,
          baseVoiceName: workspace?.baseVoiceName,
          previewOnly,
          agentConfig: agentPayload,
        }),
      });
      const data = await readJsonResponse<{
        logId?: string;
        mode?: 'pstn' | 'local-preview';
        telephonyProvider?: string;
        voiceProvider?: string;
        providerCallId?: string;
        transcript?: string;
        audioBase64?: string;
        mimeType?: string;
        estimatedCostCents?: number;
        error?: string;
      }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not initiate call.');
      }

      if (data.audioBase64 && data.mimeType) {
        pendingOpeningClipRef.current = { base64: data.audioBase64, mimeType: data.mimeType };
      } else {
        pendingOpeningClipRef.current = null;
      }
      if (data.transcript) {
        setLastSpokenText(data.transcript);
      }
      setOpeningAudio(null);

      const mode = data.mode || 'local-preview';
      const logId =
        data.logId ||
        (await onCreateCallLog({
          contactPhone: dialPhone,
          contactName: contactName.trim(),
          status: mode === 'pstn' ? 'ringing' : 'local-preview',
          voiceMode: 'cloned-live',
          scriptText: data.transcript || scriptText.trim() || 'Live mic voice call',
          durationSec: 0,
          telephonyProvider: data.telephonyProvider || 'browser-audio',
          voiceProvider: data.voiceProvider || workspace?.voiceProvider || 'gemini-voice-design',
          providerCallId: data.providerCallId || '',
          estimatedCostCents: data.estimatedCostCents ?? 0,
        }));

      const initialPhase: 'connecting' | 'ringing' = mode === 'pstn' ? 'connecting' : 'ringing';
      if (mode === 'local-preview') {
        startOutboundRingIfNeeded();
      }
      setElapsedSec(0);
      setActiveCall({
        logId,
        providerCallId: data.providerCallId || 'local',
        mode,
        phase: initialPhase,
        startedAt: Date.now(),
        phone: dialPhone,
        name: contactName.trim(),
        accumulatedCostCents: 0,
      });
    } catch (err) {
      stopOutboundRing();
      setConnectingSlowWarn(false);
      if (preWarmedStreamRef.current) {
        preWarmedStreamRef.current.getTracks().forEach((t) => t.stop());
        preWarmedStreamRef.current = null;
      }
      if (preWarmedCaptureCtxRef.current && preWarmedCaptureCtxRef.current.state !== 'closed') {
        void preWarmedCaptureCtxRef.current.close().catch(() => {});
      }
      preWarmedCaptureCtxRef.current = null;
      pendingOpeningClipRef.current = null;
      const errText = err instanceof Error ? err.message : 'Outbound call failed.';
      playUnreachableTone();
      setCallOutcomeAlert({
        kind: 'failed',
        title: 'Call could not connect',
        detail: errText,
        phone: dialPhone,
      });
      setErrorMsg(errText);
    } finally {
      setCalling(false);
    }
  };

  const handleMidCallSpeak = async (textToSpeak: string) => {
    if (!activeCall || !textToSpeak.trim()) return;
    unlockAudio();
    setErrorMsg('');
    const phrase = textToSpeak.trim();

    // Fast path over live WebSocket when active
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      if (callVoiceModeRef.current === 'voice-agent' && selectedCallAgentRef.current) {
        const wsType =
          activeCall.mode === 'local-preview' ? 'agent_simulate_caller' : 'agent_directive';
        liveWsRef.current.send(JSON.stringify({ type: wsType, text: phrase }));
        setLivePhrase('');
        return;
      }
      speakingRef.current = true;
      setSpeaking(true);
      if (activeCall.mode === 'pstn') {
        triggerEchoGuardWindow(450);
      } else {
        syncAudioGains();
      }
      if (speakingSafetyTimerRef.current) clearTimeout(speakingSafetyTimerRef.current);
      speakingSafetyTimerRef.current = setTimeout(() => {
        speakingSafetyTimerRef.current = null;
        speakingRef.current = false;
        setSpeaking(false);
        syncAudioGains();
      }, 15_000);
      liveWsRef.current.send(JSON.stringify({ type: 'speak_text', text: phrase }));
      setLivePhrase('');
      setLastSpokenText(phrase);
      return;
    }

    speakingRef.current = true;
    setSpeaking(true);
    if (activeCall.mode === 'pstn') {
      triggerEchoGuardWindow(450);
    } else {
      syncAudioGains();
    }
    try {
      const token = await getToken();
      const speakVoiceProvider =
        callVoiceMode === 'voice-agent' && selectedCallAgent?.voiceEngine !== 'cloned-voice'
          ? 'deepgram-aura'
          : workspace?.voiceProvider;
      const speakVoiceId =
        speakVoiceProvider === 'deepgram-aura'
          ? selectedCallAgent?.auraVoiceModel || 'aura-2-thalia-en'
          : workspace?.voiceId;
      const resp = await fetch(`/api/calls/${encodeURIComponent(activeCall.providerCallId)}/speak`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          text: phrase,
          voiceProvider: speakVoiceProvider,
          voiceId: speakVoiceId,
          stylePrompt: workspace?.voiceStylePrompt,
          baseVoiceName: workspace?.baseVoiceName,
        }),
      });
      const data = await readJsonResponse<{
        audioBase64?: string;
        mimeType?: string;
        estimatedCostCents?: number;
        error?: string;
      }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not synthesize live phrase.');
      }
      if (data.audioBase64 && data.mimeType && activeCall.mode === 'local-preview') {
        playBase64Audio(data.audioBase64, data.mimeType);
      }
      const nextCost = Number((activeCall.accumulatedCostCents + (data.estimatedCostCents || 0)).toFixed(3));
      setActiveCall((prev) => (prev ? { ...prev, accumulatedCostCents: nextCost } : null));
      await safeUpdateCallLog(activeCall.logId, {
        scriptText: phrase,
        estimatedCostCents: nextCost,
      });
      setLivePhrase('');
      setLastSpokenText(phrase);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Speak failed.');
    } finally {
      speakingRef.current = false;
      setSpeaking(false);
      syncAudioGains();
    }
  };

  const sendWavUtteranceFallbackHttp = async (wavBytes: Uint8Array, isManual: boolean) => {
    const call = activeCallRef.current;
    if (!call || wavBytes.byteLength < 600) return;
    setSpeaking(true);
    try {
      const token = await getToken();
      const resp = await fetch(
        `/api/calls/${encodeURIComponent(call.providerCallId)}/speak-audio`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            audioBase64: uint8ToBase64(wavBytes),
            mimeType: 'audio/wav',
            voiceProvider: workspaceRef.current?.voiceProvider,
            voiceId: workspaceRef.current?.voiceId,
            stylePrompt: workspaceRef.current?.voiceStylePrompt,
            baseVoiceName: workspaceRef.current?.baseVoiceName,
            engine: liveEngineRef.current,
            removeBackgroundNoise: s2sNoiseIsolationRef.current,
          }),
        },
      );
      const data = await readJsonResponse<{
        transcript?: string;
        audioBase64?: string;
        mimeType?: string;
        provider?: string;
        model?: string;
        usedFallbackModel?: boolean;
        estimatedCostCents?: number;
        error?: string;
      }>(resp);
      if (!resp.ok) {
        if (!isManual && resp.status === 400 && data.error?.includes('No clear speech')) {
          return;
        }
        throw new Error(data.error || 'Could not convert speech.');
      }
      if (data.provider === 'elevenlabs-s2s') {
        if (data.usedFallbackModel) {
          setEngineNotice(
            'Voice Changer v2 was unavailable; using legacy English STS v2 fallback.',
          );
        } else {
          setEngineNotice((prev) =>
            prev.startsWith('Voice Changer v2 was unavailable') ? '' : prev,
          );
        }
      }
      if (data.audioBase64 && data.mimeType && call.mode === 'local-preview') {
        if (!headsetModeRef.current) {
          const preDuck = Date.now() + 2500;
          previewDuckUntilRef.current = Math.max(previewDuckUntilRef.current, preDuck);
          speakerDuckUntilRef.current = Math.max(speakerDuckUntilRef.current, preDuck);
        }
        playBase64Audio(data.audioBase64, data.mimeType);
      }
      if (data.transcript) setLastSpokenText(data.transcript);
      const nextCost = Number(
        (call.accumulatedCostCents + (data.estimatedCostCents || 0)).toFixed(3),
      );
      setActiveCall((prev) => (prev ? { ...prev, accumulatedCostCents: nextCost } : null));
      await safeUpdateCallLog(call.logId, {
        scriptText: data.transcript || call.name || 'Live mic voice',
        estimatedCostCents: nextCost,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Mic conversion failed.');
    } finally {
      setSpeaking(false);
    }
  };

  const flushUtteranceChunks = (isManual: boolean) => {
    const session = micStreamSessionRef.current;
    if (!session) return;

    if (
      liveEngineRef.current === 'rvc-stream' &&
      liveWsRef.current &&
      liveWsRef.current.readyState === WebSocket.OPEN
    ) {
      liveWsRef.current.send(JSON.stringify({ type: 'rvc_flush' }));
      return;
    }

    if (
      liveEngineRef.current === 'streaming-stt-tts' &&
      !sttFallbackRef.current &&
      liveWsRef.current &&
      liveWsRef.current.readyState === WebSocket.OPEN
    ) {
      liveWsRef.current.send(JSON.stringify({ type: 'flush_phrase' }));
      return;
    }

    const wasPtt = Boolean(session.wasPttHeld);
    if (session.utteranceChunks.length === 0) return;
    const chunksToSend = session.utteranceChunks;
    session.utteranceChunks = [];
    session.preRoll = [];
    session.speechDetected = false;
    session.consecutiveVoiceFrames = 0;
    session.sileroProb = 0;
    session.lastVoiceAt = 0;
    session.silenceSince = 0;
    session.segmentStartedAt = Date.now();
    session.s2sCooldownUntil = Date.now() + 350;
    session.sileroVad?.reset();
    micSpeechDetectedRef.current = false;
    setMicSpeechDetected(false);

    const wavBytes = encodePcm16BytesAsWav(chunksToSend, 16000);
    // Require at least ~250ms of audio (44-byte WAV header + 8000 bytes @ 16kHz PCM16) so clicks/breaths never hallucinate
    if (wavBytes.byteLength < 8044) {
      syncAudioGains();
      return;
    }

    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      speakingRef.current = true;
      setSpeaking(true);
      if (
        !headsetModeRef.current &&
        (activeCallRef.current?.mode === 'local-preview' || monitorSelfPstnRef.current)
      ) {
        const preDuck = Date.now() + 6500;
        previewDuckUntilRef.current = Math.max(previewDuckUntilRef.current, preDuck);
        speakerDuckUntilRef.current = Math.max(speakerDuckUntilRef.current, preDuck);
      }
      if (activeCallRef.current?.mode === 'pstn') {
        triggerEchoGuardWindow(1200);
      } else {
        syncAudioGains();
      }
      const utteranceId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      liveWsRef.current.send(
        JSON.stringify({
          type: 's2s_utterance',
          utteranceId,
          isManual: isManual || wasPtt,
          removeBackgroundNoise: s2sNoiseIsolationRef.current,
          wavBase64: uint8ToBase64(wavBytes),
        }),
      );
    } else {
      void sendWavUtteranceFallbackHttp(wavBytes, isManual);
    }
  };

  function stopLiveMicSession() {
    if (preWarmedStreamRef.current) {
      preWarmedStreamRef.current.getTracks().forEach((t) => t.stop());
      preWarmedStreamRef.current = null;
    }
    if (preWarmedCaptureCtxRef.current && preWarmedCaptureCtxRef.current.state !== 'closed') {
      void preWarmedCaptureCtxRef.current.close().catch(() => {});
    }
    preWarmedCaptureCtxRef.current = null;
    const session = micStreamSessionRef.current;
    if (!session) return;
    session.active = false;
    try {
      if (session.workletNode) {
        session.workletNode.port.onmessage = null;
        session.workletNode.disconnect();
      }
      if (session.workletBlobUrl) {
        URL.revokeObjectURL(session.workletBlobUrl);
      }
      session.processor?.disconnect();
      session.silentGain?.disconnect();
    } catch {
      // ignore
    }
    session.stream.getTracks().forEach((t) => t.stop());
    if (session.sileroVad) {
      void session.sileroVad.dispose();
      session.sileroVad = null;
    }
    if (session.captureCtx && session.captureCtx.state !== 'closed') {
      void session.captureCtx.close().catch(() => {});
    }
    micStreamSessionRef.current = null;
    setMicRecording(false);
    setMicMuted(false);
    micMutedRef.current = false;
    lastMicLevelValRef.current = 0;
    setMicLevel(0);
    setVadSpeechProb(0);
    setVadEngine('initializing');
  }

  const startLiveMicSession = async (overrideDeviceId?: string) => {
    if (!activeCallRef.current || micStreamSessionRef.current?.active) return;
    setErrorMsg('');
    setMicMuted(false);
    micMutedRef.current = false;
    const requestedDeviceId =
      overrideDeviceId ??
      (audioRouteModeRef.current === 'headset' && selectedMicIdRef.current === 'default'
        ? findPreferredHeadsetMicId(micDevicesRef.current) || selectedMicIdRef.current
        : selectedMicIdRef.current);
    try {
      const preWarmed = overrideDeviceId ? null : preWarmedStreamRef.current;
      if (!overrideDeviceId) preWarmedStreamRef.current = null;
      const stream =
        preWarmed && preWarmed.getAudioTracks().some((t) => t.readyState === 'live')
          ? preWarmed
          : await navigator.mediaDevices.getUserMedia({
              audio: buildMicAudioConstraints(requestedDeviceId),
            });
      void refreshAudioDevices();
      if (!activeCallRef.current || activeCallRef.current.phase !== 'connected') {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const preWarmedCtx = preWarmedCaptureCtxRef.current;
      preWarmedCaptureCtxRef.current = null;
      let captureCtx: AudioContext;
      if (preWarmedCtx && preWarmedCtx.state !== 'closed') {
        captureCtx = preWarmedCtx;
      } else {
        try {
          captureCtx = new AudioCtx({ latencyHint: 'interactive' });
        } catch {
          captureCtx = new AudioCtx();
        }
      }
      await captureCtx.resume().catch(() => {});
      const resumeCaptureCtxIfNeeded = () => {
        if (captureCtx.state !== 'running' && captureCtx.state !== 'closed') {
          void captureCtx.resume().catch(() => {});
        }
      };
      if (captureCtx.state !== 'running') {
        const resumeOnGesture = () => {
          resumeCaptureCtxIfNeeded();
          if (captureCtx.state === 'running' || captureCtx.state === 'closed') {
            window.removeEventListener('pointerdown', resumeOnGesture);
            window.removeEventListener('keydown', resumeOnGesture);
          }
        };
        window.addEventListener('pointerdown', resumeOnGesture, { passive: true });
        window.addEventListener('keydown', resumeOnGesture, { passive: true });
      }
      const source = captureCtx.createMediaStreamSource(stream);
      const silentGain = captureCtx.createGain();
      silentGain.gain.value = 0;

      const session: NonNullable<typeof micStreamSessionRef.current> = {
        active: true,
        stream,
        captureCtx,
        workletNode: null,
        workletBlobUrl: null,
        processor: null,
        silentGain,
        preRoll: [],
        pendingWsChunks: [],
        utteranceChunks: [],
        speechDetected: false,
        consecutiveVoiceFrames: 0,
        wasPttHeld: false,
        pttTailUntil: 0,
        lastVoiceAt: 0,
        silenceSince: 0,
        segmentStartedAt: Date.now(),
        noiseFloor: 0.0025,
        sileroVad: null,
        sileroReady: false,
        sileroProb: 0,
        wasSpeakerDucked: false,
        s2sCooldownUntil: 0,
        lastProbUiAt: 0,
        lastProbUiVal: 0,
      };
      micStreamSessionRef.current = session;
      captureCtx.onstatechange = () => {
        if (session.active && captureCtx.state !== 'running' && captureCtx.state !== 'closed') {
          void captureCtx.resume().catch(() => {});
        }
      };
      stream.getAudioTracks().forEach((track) => {
        track.onended = () => {
          if (
            session.active &&
            micStreamSessionRef.current === session &&
            activeCallRef.current?.phase === 'connected'
          ) {
            stopLiveMicSession();
            void startLiveMicSession();
          }
        };
      });
      setMicRecording(true);
      setMicSpeechDetected(false);
      micSpeechDetectedRef.current = false;
      setVadEngine('initializing');
      setVadSpeechProb(0);

      void createSileroVadDetector()
        .then((detector) => {
          if (!session.active) {
            void detector.dispose();
            return;
          }
          session.sileroVad = detector;
          session.sileroReady = true;
          setVadEngine('silero-wasm');
        })
        .catch(() => {
          if (session.active) {
            session.sileroReady = false;
            setVadEngine('dsp-fallback');
          }
        });

      const processCapturedFrame = (
        pcm16Bytes: Uint8Array,
        rms: number,
        frameDurationMs: number,
        voiceLikelihood = 0.75,
      ) => {
        if (!session.active) return;
        const call = activeCallRef.current;
        if (!call || call.phase !== 'connected') return;

        if (micMutedRef.current) {
          updateMicLevelMeter(0);
          return;
        }

        const now = Date.now();
        // Normal direct call: stream raw 16kHz PCM16 straight to the server with zero VAD/PTT/cloning interference
        if (callVoiceModeRef.current === 'normal') {
          updateMicLevelMeter(rms);
          const wsOpenNormal = Boolean(liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN);
          if (wsOpenNormal) {
            while (session.pendingWsChunks.length > 0) {
              const queued = session.pendingWsChunks.shift();
              if (queued) sendPcmFrameToLiveWs(liveWsRef.current!, 'mic_pcm16', queued);
            }
            sendPcmFrameToLiveWs(liveWsRef.current!, 'mic_pcm16', pcm16Bytes);
          } else {
            session.pendingWsChunks.push(pcm16Bytes);
            if (session.pendingWsChunks.length > 40) session.pendingWsChunks.shift();
          }
          return;
        }
        const isLocalAgentPreviewFrame =
          call.mode === 'local-preview' &&
          callVoiceModeRef.current === 'voice-agent' &&
          Boolean(selectedCallAgentRef.current);
        // AI Agent Audio Test always streams hands-free so the user acts as a normal caller, regardless of cloned-voice PTT setting.
        const isPttMode = isLocalAgentPreviewFrame ? false : micControlModeRef.current === 'ptt';
        const isPttActive = isPttMode && pttHeldRef.current;
        const isHeadset = headsetModeRef.current;

        // Strictly gate laptop/phone mic while your own cloned voice plays out of the speaker
        // so Hands-Free never transcribes and repeats its own playback.
        const audioElPlaying = Boolean(
          audioRef.current &&
            !audioRef.current.paused &&
            !audioRef.current.ended &&
            audioRef.current.readyState >= 2,
        );
        const previewAudioActive = previewSourcesRef.current.size > 0;
        if (
          isLocalAgentPreviewFrame &&
          agentBrowserPlayingRef.current &&
          !audioElPlaying &&
          !previewAudioActive &&
          !speakingRef.current &&
          now >= previewDuckUntilRef.current
        ) {
          agentBrowserPlayingRef.current = false;
          sendAgentPlaybackState(false, 60);
        }
        const agentPreviewDuckActive =
          isLocalAgentPreviewFrame &&
          (audioElPlaying ||
            previewAudioActive ||
            speakingRef.current ||
            agentBrowserPlayingRef.current ||
            now < previewDuckUntilRef.current);
        const speakerDuckActive =
          agentPreviewDuckActive ||
          (!isPttMode &&
            !isHeadset &&
            (call.mode === 'local-preview' || monitorSelfPstnRef.current) &&
            (previewAudioActive ||
              now < speakerDuckUntilRef.current ||
              (call.mode === 'local-preview' &&
                (now < previewDuckUntilRef.current || audioElPlaying))));

        if (speakerDuckActive) {
          session.wasSpeakerDucked = true;
          updateMicLevelMeter(0);
          session.consecutiveVoiceFrames = 0;
          session.sileroProb = 0;
          if (session.speechDetected) {
            session.speechDetected = false;
            session.preRoll = [];
            session.utteranceChunks = [];
            micSpeechDetectedRef.current = false;
            setMicSpeechDetected(false);
            notifyMicActivity(false);
          }
          const isLocalAgentPreviewDucked =
            activeCallRef.current?.mode === 'local-preview' &&
            callVoiceModeRef.current === 'voice-agent' &&
            Boolean(selectedCallAgentRef.current);
          if (
            isLocalAgentPreviewDucked &&
            liveWsRef.current?.readyState === WebSocket.OPEN &&
            now - lastKeepClockAtRef.current >= 160
          ) {
            lastKeepClockAtRef.current = now;
            sendPcmFrameToLiveWs(liveWsRef.current, 'mic_pcm16', keepClockSilenceRef.current);
          } else if (
            !isLocalAgentPreviewDucked &&
            liveEngineRef.current === 'streaming-stt-tts' &&
            (deepgramConfiguredRef.current || assemblyaiConfiguredRef.current) &&
            !sttFallbackRef.current &&
            liveWsRef.current?.readyState === WebSocket.OPEN &&
            now - lastKeepClockAtRef.current >= 220
          ) {
            lastKeepClockAtRef.current = now;
            sendPcmFrameToLiveWs(liveWsRef.current, 'mic_pcm16', keepClockSilenceRef.current);
          }
          return;
        }
        if (session.wasSpeakerDucked) {
          session.wasSpeakerDucked = false;
          session.speechDetected = false;
          session.consecutiveVoiceFrames = 0;
          session.sileroProb = 0;
          session.preRoll = [];
          session.utteranceChunks = [];
          session.silenceSince = 0;
          session.lastVoiceAt = 0;
          session.sileroVad?.reset();
        }

        const wsOpen = Boolean(liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN);
        const isLocalAgentPreview =
          activeCallRef.current?.mode === 'local-preview' &&
          callVoiceModeRef.current === 'voice-agent' &&
          Boolean(selectedCallAgentRef.current);
        if (isLocalAgentPreview) {
          updateMicLevelMeter(rms);
          if (rms > 0.008) {
            agentOrbAudioLevelRef.current = Math.max(
              agentOrbAudioLevelRef.current,
              Math.min(1, rms * 8.5),
            );
          }
          if (wsOpen) {
            while (session.pendingWsChunks.length > 0) {
              const queued = session.pendingWsChunks.shift();
              if (queued) sendPcmFrameToLiveWs(liveWsRef.current!, 'mic_pcm16', queued);
            }
            sendPcmFrameToLiveWs(liveWsRef.current!, 'mic_pcm16', pcm16Bytes);
          } else {
            session.pendingWsChunks.push(pcm16Bytes);
            if (session.pendingWsChunks.length > 40) session.pendingWsChunks.shift();
          }
          return;
        }
        const activeLiveEngine = liveEngineRef.current;
        const isStreamingStt = activeLiveEngine === 'streaming-stt-tts' && !sttFallbackRef.current;
        const isRvcStream = activeLiveEngine === 'rvc-stream';

        if (isPttMode) {
          if (isPttActive) {
            updateMicLevelMeter(rms);
            session.pttTailUntil = now + 60;
            if (!session.wasPttHeld) {
              session.wasPttHeld = true;
              session.speechDetected = true;
              session.segmentStartedAt = now;
              micSpeechDetectedRef.current = true;
              setMicSpeechDetected(true);
              notifyMicActivity(true);
              syncAudioGains();
            }
            if (isRvcStream || isStreamingStt) {
              if (wsOpen) {
                sendPcmFrameToLiveWs(
                  liveWsRef.current!,
                  isRvcStream ? 'rvc_pcm16' : 'mic_pcm16',
                  pcm16Bytes,
                );
              }
            } else {
              session.utteranceChunks.push(pcm16Bytes);
            }
          } else if (session.wasPttHeld && now < session.pttTailUntil) {
            updateMicLevelMeter(rms);
            if (isRvcStream || isStreamingStt) {
              if (wsOpen) {
                sendPcmFrameToLiveWs(
                  liveWsRef.current!,
                  isRvcStream ? 'rvc_pcm16' : 'mic_pcm16',
                  pcm16Bytes,
                );
              }
            } else {
              session.utteranceChunks.push(pcm16Bytes);
            }
          } else {
            updateMicLevelMeter(0);
            if (session.wasPttHeld) {
              session.wasPttHeld = false;
              session.pttTailUntil = 0;
              session.speechDetected = false;
              session.preRoll = [];
              session.sileroVad?.reset();
              micSpeechDetectedRef.current = false;
              setMicSpeechDetected(false);
              notifyMicActivity(false);
              syncAudioGains();
              if (isRvcStream || isStreamingStt) {
                if (wsOpen) {
                  if (!isRvcStream) lastFlushPhraseAtRef.current = now;
                  liveWsRef.current!.send(
                    JSON.stringify({ type: isRvcStream ? 'rvc_flush' : 'flush_phrase' }),
                  );
                }
              } else {
                flushUtteranceChunks(true);
              }
            }
          }
          return;
        }

        // Skip feeding Silero during Path B post-flush cooldown so room tail never re-triggers immediately
        if (!isStreamingStt && !isRvcStream && !session.speechDetected && now < session.s2sCooldownUntil) {
          updateMicLevelMeter(0);
          return;
        }

        // Feed Silero neural VAD asynchronously off 32ms frame without stalling outbound audio
        if (session.sileroVad && session.sileroReady) {
          void session.sileroVad
            .processPcm16Bytes(pcm16Bytes)
            .then((prob) => {
              if (!session.active || session.wasSpeakerDucked) return;
              session.sileroProb = prob;
              const uiNow = Date.now();
              if (
                uiNow - session.lastProbUiAt >= 120 &&
                Math.abs(prob - session.lastProbUiVal) >= 0.05
              ) {
                session.lastProbUiAt = uiNow;
                session.lastProbUiVal = prob;
                setVadSpeechProb(prob);
              }
            })
            .catch(() => {
              // ignore transient WASM inference errors
            });
        }

        updateMicLevelMeter(rms);

        // Hybrid Silero neural VAD + acoustic guard (automatic fallback to speech-band DSP if WASM unavailable)
        const callerIsLoud =
          !isHeadset &&
          echoGuardEnabledRef.current &&
          (now < callerLoudUntilRef.current || (speakingRef.current && now < echoGuardUntilRef.current));
        const speakerBleedFloor = callerIsLoud
          ? Math.max(0.0022, Math.min(0.008, callerRmsRef.current * speakerVolumeRef.current * 0.14))
          : 0;
        const baseThreshold = callerIsLoud
          ? Math.max(speakerBleedFloor, session.noiseFloor * 1.4)
          : Math.max(0.0008, session.noiseFloor * 1.25);

        let isVoice = false;
        let confirmedVoice = false;
        if (session.sileroReady) {
          const prob = session.sileroProb;
          const onsetProb = callerIsLoud ? 0.58 : 0.48;
          const sustainProb = callerIsLoud ? 0.38 : 0.32;
          const energyFloor = callerIsLoud ? Math.max(speakerBleedFloor, 0.0018) : 0.00035;
          isVoice = (prob >= sustainProb || (rms > baseThreshold * 1.3 && voiceLikelihood >= 0.42)) && rms >= energyFloor;
          if (isVoice) {
            session.consecutiveVoiceFrames += 1;
            session.lastVoiceAt = now;
            session.silenceSince = 0;
          } else {
            session.consecutiveVoiceFrames = 0;
            if (!callerIsLoud && !session.speechDetected && prob < 0.25 && rms < 0.012) {
              session.noiseFloor = Math.max(0.0006, Math.min(0.0026, session.noiseFloor * 0.94 + rms * 0.06));
            }
          }
          confirmedVoice =
            isVoice &&
            (session.speechDetected ||
              prob >= onsetProb ||
              session.consecutiveVoiceFrames >= 2);
        } else {
          const threshold = voiceLikelihood < 0.28 ? baseThreshold * 2.2 : baseThreshold;
          isVoice = rms > threshold;
          if (isVoice) {
            session.consecutiveVoiceFrames += 1;
            session.lastVoiceAt = now;
            session.silenceSince = 0;
          } else {
            session.consecutiveVoiceFrames = 0;
            if (!callerIsLoud && !session.speechDetected && rms < 0.012) {
              session.noiseFloor = Math.max(0.0007, Math.min(0.0026, session.noiseFloor * 0.94 + rms * 0.06));
            }
          }
          const strongOnset = rms > threshold * 1.45 && voiceLikelihood >= 0.34;
          confirmedVoice =
            isVoice &&
            (session.speechDetected ||
              strongOnset ||
              session.consecutiveVoiceFrames >= 2 ||
              (rms > threshold * 1.15 && voiceLikelihood >= 0.42));
        }

        const justStartedSpeech = confirmedVoice && !session.speechDetected;
        if (justStartedSpeech) {
          session.speechDetected = true;
          session.segmentStartedAt = now;
          micSpeechDetectedRef.current = true;
          setMicSpeechDetected(true);
          notifyMicActivity(true);
          syncAudioGains();
        }

        // Path A1 (STT -> TTS): Always send a continuous, uncut mic PCM16 stream to STT.
        // Never drop frames or inject zeroes during speech; let Deepgram Flux/Nova own turn detection
        // in Hands-Free mode (ForceEndTurn is reserved for Push-to-Talk or Gemini Live STT fallback).
        if (isStreamingStt) {
          if (session.speechDetected && !confirmedVoice && now - session.lastVoiceAt >= 650) {
            session.speechDetected = false;
            session.preRoll = [];
            micSpeechDetectedRef.current = false;
            setMicSpeechDetected(false);
            notifyMicActivity(false);
            syncAudioGains();
            if (
              !deepgramConfiguredRef.current &&
              !assemblyaiConfiguredRef.current &&
              wsOpen
            ) {
              lastFlushPhraseAtRef.current = now;
              liveWsRef.current!.send(JSON.stringify({ type: 'flush_phrase' }));
            }
          }
          if (session.preRoll.length > 0) {
            session.preRoll = [];
          }
          if (wsOpen) {
            while (session.pendingWsChunks.length > 0) {
              const queued = session.pendingWsChunks.shift();
              if (queued) {
                sendPcmFrameToLiveWs(liveWsRef.current!, 'mic_pcm16', queued);
              }
            }
            sendPcmFrameToLiveWs(liveWsRef.current!, 'mic_pcm16', pcm16Bytes);
          } else {
            session.pendingWsChunks.push(pcm16Bytes);
            if (session.pendingWsChunks.length > 150) session.pendingWsChunks.shift();
          }
          return;
        }

        // Path A2 (Seed-VC / RVC Stream): Silero-gated continuous speech window with 400ms consonant pre-roll & neural turn soft-flush
        if (isRvcStream) {
          const trailingSilenceMs = 1150;
          const maxPreRoll = Math.max(6, Math.min(20, Math.round(420 / Math.max(15, frameDurationMs))));
          if (justStartedSpeech && session.preRoll.length > 0) {
            for (const preChunk of session.preRoll) {
              if (wsOpen) {
                sendPcmFrameToLiveWs(liveWsRef.current!, 'rvc_pcm16', preChunk);
              } else {
                session.pendingWsChunks.push(preChunk);
                if (session.pendingWsChunks.length > 150) session.pendingWsChunks.shift();
              }
            }
            session.preRoll = [];
          }

          if (confirmedVoice || (session.speechDetected && now - session.lastVoiceAt < trailingSilenceMs)) {
            if (wsOpen) {
              while (session.pendingWsChunks.length > 0) {
                const queued = session.pendingWsChunks.shift();
                if (queued) {
                  sendPcmFrameToLiveWs(liveWsRef.current!, 'rvc_pcm16', queued);
                }
              }
              sendPcmFrameToLiveWs(liveWsRef.current!, 'rvc_pcm16', pcm16Bytes);
            } else {
              session.pendingWsChunks.push(pcm16Bytes);
              if (session.pendingWsChunks.length > 150) session.pendingWsChunks.shift();
            }
          } else if (session.speechDetected) {
            session.speechDetected = false;
            session.preRoll = [];
            micSpeechDetectedRef.current = false;
            setMicSpeechDetected(false);
            notifyMicActivity(false);
            syncAudioGains();
            if (wsOpen) {
              liveWsRef.current!.send(JSON.stringify({ type: 'rvc_soft_flush' }));
            }
          } else {
            session.preRoll.push(pcm16Bytes);
            if (session.preRoll.length > maxPreRoll) session.preRoll.shift();
          }
          return;
        }

        // Path B: Utterance WAV stream for ElevenLabs Direct Speech-to-Speech or fallback
        if (justStartedSpeech && session.preRoll.length > 0) {
          session.utteranceChunks.push(...session.preRoll);
          session.preRoll = [];
        }
        if (session.speechDetected) {
          session.utteranceChunks.push(pcm16Bytes);
          const segAgeMs = now - session.segmentStartedAt;
          if (!isVoice) {
            if (!session.silenceSince) session.silenceSince = now;
            // Allow natural mid-sentence pauses (~750ms), or cut cleanly at a brief pause after 12s
            if (now - session.silenceSince >= 750 || (segAgeMs >= 12000 && now - session.silenceSince >= 220)) {
              flushUtteranceChunks(false);
              return;
            }
          }
          if (segAgeMs >= 15000) {
            flushUtteranceChunks(false);
          }
        } else {
          session.preRoll.push(pcm16Bytes);
          // Keep ~380ms pre-roll on client (server trims cleanly to 220ms lead / 240ms trail before upload)
          if (session.preRoll.length > 12) session.preRoll.shift();
        }
      };

      const attachScriptProcessor = () => {
        if (!session.active || session.processor) return;
        const processor = captureCtx.createScriptProcessor(2048, 1, 1);
        session.processor = processor;
        const hpState: MicHighPassState = { prevX: 0, prevY: 0 };
        const frameDurationMs = (2048 / Math.max(8000, captureCtx.sampleRate)) * 1000;
        processor.onaudioprocess = (e) => {
          const rawInput = e.inputBuffer.getChannelData(0);
          const filtered = new Float32Array(rawInput);
          const rms = applyVoiceHighPassInPlace(filtered, captureCtx.sampleRate, hpState);
          const pcm16Bytes = downsampleFloat32ToPcm16Bytes(filtered, captureCtx.sampleRate, 16000);
          processCapturedFrame(pcm16Bytes, rms, frameDurationMs);
        };
        source.connect(processor);
        processor.connect(silentGain);
        silentGain.connect(captureCtx.destination);
        if (captureCtx.state === 'suspended') {
          void captureCtx.resume().catch(() => {});
        }
      };

      let workletReady = false;
      if (typeof AudioWorkletNode !== 'undefined' && captureCtx.audioWorklet) {
        try {
          const blobUrl = createMicWorkletBlobUrl();
          session.workletBlobUrl = blobUrl;
          await captureCtx.audioWorklet.addModule(blobUrl);
          if (!session.active) {
            URL.revokeObjectURL(blobUrl);
            session.workletBlobUrl = null;
            return;
          }
          const workletNode = new AudioWorkletNode(captureCtx, MIC_WORKLET_PROCESSOR_NAME, {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
          });
          session.workletNode = workletNode;
          let gotWorkletFrame = false;
          const watchdog = setTimeout(() => {
            if (!session.active || gotWorkletFrame) return;
            try {
              workletNode.port.onmessage = null;
              workletNode.disconnect();
            } catch {
              // ignore
            }
            if (session.workletNode === workletNode) {
              session.workletNode = null;
            }
            attachScriptProcessor();
          }, 450);

          workletNode.port.onmessage = (
            ev: MessageEvent<{
              pcm16Buffer: ArrayBuffer;
              rms: number;
              voiceLikelihood?: number;
              frameMs?: number;
            }>,
          ) => {
            if (!gotWorkletFrame) {
              gotWorkletFrame = true;
              clearTimeout(watchdog);
            }
            if (!session.active || !ev.data?.pcm16Buffer) return;
            processCapturedFrame(
              new Uint8Array(ev.data.pcm16Buffer),
              ev.data.rms || 0,
              ev.data.frameMs || 32,
              typeof ev.data.voiceLikelihood === 'number' ? ev.data.voiceLikelihood : 0.75,
            );
          };
          source.connect(workletNode);
          workletNode.connect(silentGain);
          silentGain.connect(captureCtx.destination);
          if (captureCtx.state === 'suspended') {
            void captureCtx.resume().catch(() => {});
          }
          workletReady = true;
        } catch {
          if (session.workletBlobUrl) {
            URL.revokeObjectURL(session.workletBlobUrl);
            session.workletBlobUrl = null;
          }
          session.workletNode = null;
        }
      }

      if (!workletReady && session.active) {
        attachScriptProcessor();
      }
    } catch {
      stopLiveMicSession();
      setErrorMsg('Tap "Start Live Mic" above and allow microphone access to talk live.');
    }
  };

  useEffect(() => {
    if (!activeCall || activeCall.phase !== 'connected') {
      autoMicStartedForCallRef.current = '';
      setPttHeld(false);
      pttHeldRef.current = false;
      setMicMuted(false);
      micMutedRef.current = false;
      setMonitorSelfPstn(false);
      monitorSelfPstnRef.current = false;
      clearEchoGuardWindow();
      if (!activeCall) stopLiveMicSession();
      return;
    }
    if (autoMicStartedForCallRef.current === activeCall.logId) return;
    autoMicStartedForCallRef.current = activeCall.logId;
    if (
      activeCall.mode === 'pstn' &&
      callVoiceModeRef.current === 'voice-agent' &&
      Boolean(selectedCallAgentRef.current)
    ) {
      // On live PSTN AI Agent calls, keep operator mic muted initially so the AI Agent handles the customer autonomously
      micMutedRef.current = true;
      setMicMuted(true);
      return;
    }
    void startLiveMicSession();
  }, [activeCall?.logId, activeCall?.phase]);

  useEffect(() => {
    if (
      !activeCall ||
      activeCall.phase !== 'connected' ||
      callVoiceMode !== 'cloned' ||
      !micRecording ||
      micMuted ||
      micControlMode !== 'ptt'
    ) {
      return;
    }
    const isTypingTarget = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat || isTypingTarget(e.target)) return;
      e.preventDefault();
      pttHeldRef.current = true;
      setPttHeld(true);
      unlockAudio();
      const activeMic = micStreamSessionRef.current;
      if (activeMic?.active && activeMic.stream.getAudioTracks().every((t) => t.readyState === 'ended')) {
        stopLiveMicSession();
        void startLiveMicSession();
      } else if (
        activeMic?.captureCtx &&
        activeMic.captureCtx.state !== 'running' &&
        activeMic.captureCtx.state !== 'closed'
      ) {
        void activeMic.captureCtx.resume().catch(() => {});
      }
      notifyMicActivity(true);
      syncAudioGains();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || isTypingTarget(e.target)) return;
      e.preventDefault();
      pttHeldRef.current = false;
      setPttHeld(false);
      notifyMicActivity(false);
      syncAudioGains();
    };
    const onBlur = () => {
      if (pttHeldRef.current) {
        pttHeldRef.current = false;
        setPttHeld(false);
        notifyMicActivity(false);
        syncAudioGains();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        onBlur();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [activeCall?.phase, micRecording, micMuted, micControlMode]);

  const handleToggleMicSpeak = async () => {
    if (!activeCall) return;
    setErrorMsg('');
    const session = micStreamSessionRef.current;
    if (session?.active) {
      const nextMuted = !micMutedRef.current;
      const wsOpen = Boolean(liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN);
      if (nextMuted) {
        // Turning Hands-Free/Mic off: discard half-captured room talk so nothing leaks out, keep typed chat active
        session.speechDetected = false;
        session.wasPttHeld = false;
        session.pttTailUntil = 0;
        session.consecutiveVoiceFrames = 0;
        session.utteranceChunks = [];
        session.preRoll = [];
        session.pendingWsChunks = [];
        setPttHeld(false);
        pttHeldRef.current = false;
        setMicSpeechDetected(false);
        micSpeechDetectedRef.current = false;
        setLiveCaption('');
        notifyMicActivity(false);
        if (wsOpen) {
          liveWsRef.current!.send(JSON.stringify({ type: 'clear_mic_buffer' }));
        }
        setMicLevel(0);
      } else {
        setPttHeld(false);
        pttHeldRef.current = false;
        session.wasPttHeld = false;
        session.pttTailUntil = 0;
        session.speechDetected = false;
        session.utteranceChunks = [];
        session.preRoll = [];
        session.pendingWsChunks = [];
        if (wsOpen) {
          liveWsRef.current!.send(JSON.stringify({ type: 'clear_mic_buffer' }));
        }
      }
      session.stream.getAudioTracks().forEach((t) => {
        t.enabled = !nextMuted;
      });
      micMutedRef.current = nextMuted;
      setMicMuted(nextMuted);
      if (!nextMuted && session.captureCtx?.state === 'suspended') {
        void session.captureCtx.resume().catch(() => {});
      }
      syncAudioGains();
      return;
    }
    await startLiveMicSession();
  };

  const handleManualSendMicNow = () => {
    flushUtteranceChunks(true);
  };

  const applyMicDeviceSelection = async (nextDeviceId: string) => {
    setSelectedMicId(nextDeviceId);
    selectedMicIdRef.current = nextDeviceId;
    try {
      window.localStorage.setItem(MIC_DEVICE_STORAGE_KEY, nextDeviceId);
    } catch {
      // ignore
    }
    if (preWarmedStreamRef.current) {
      preWarmedStreamRef.current.getTracks().forEach((t) => t.stop());
      preWarmedStreamRef.current = null;
    }
    if (micStreamSessionRef.current?.active && activeCallRef.current?.phase === 'connected') {
      const wasMuted = micMutedRef.current;
      stopLiveMicSession();
      await startLiveMicSession(nextDeviceId);
      if (wasMuted && micStreamSessionRef.current?.active) {
        micStreamSessionRef.current.stream.getAudioTracks().forEach((t) => {
          t.enabled = false;
        });
        micMutedRef.current = true;
        setMicMuted(true);
      }
    }
  };

  const handleSelectMicDevice = async (nextDeviceId: string) => {
    autoSelectedHeadsetMicRef.current = false;
    await applyMicDeviceSelection(nextDeviceId);
  };

  const handleToggleHighClarityCapture = async () => {
    const next = !highClarityCaptureRef.current;
    setHighClarityCapture(next);
    highClarityCaptureRef.current = next;
    try {
      window.localStorage.setItem(HIGH_CLARITY_CAPTURE_STORAGE_KEY, next ? 'true' : 'false');
    } catch {
      // ignore
    }
    if (micStreamSessionRef.current?.active && activeCallRef.current?.phase === 'connected') {
      await applyMicDeviceSelection(selectedMicIdRef.current);
      setSttConfigStatus(
        next ? 'Capture switched to Raw Consonants (Low-NS).' : 'Capture switched to Filtered AEC.',
      );
    }
  };

  const handleBargeIn = () => {
    stopPreviewAudioPlayback();
    clearEchoGuardWindow();
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      liveWsRef.current.send(JSON.stringify({ type: 'barge_in' }));
    }
    setSpeaking(false);
    setLiveCaption('');
  };

  const handlePressKeypadKey = async (digit: string) => {
    unlockAudio();
    playDtmfTone(digit);
    setErrorMsg('');

    const currentCall = activeCallRef.current;
    if (!currentCall) {
      setToPhone((prev) => `${prev}${digit}`);
      return;
    }

    setDtmfSentHistory((prev) => `${prev}${digit}`.slice(-24));
    if (currentCall.mode !== 'pstn' || !currentCall.providerCallId || currentCall.providerCallId === 'local') {
      return;
    }

    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      liveWsRef.current.send(JSON.stringify({ type: 'send_dtmf', text: digit }));
      return;
    }

    setSendingDtmf(true);
    try {
      const token = await getToken();
      const resp = await fetch(`/api/calls/${encodeURIComponent(currentCall.providerCallId)}/dtmf`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ digits: digit }),
      });
      if (!resp.ok) {
        const data = await readJsonResponse<{ error?: string }>(resp).catch(
          () => ({}) as { error?: string },
        );
        setErrorMsg(data.error || 'Could not send keypad tone.');
      } else {
        const data = await readJsonResponse<{ notice?: string }>(resp).catch(
          () => ({}) as { notice?: string },
        );
        if (data.notice) {
          setEngineNotice(data.notice);
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not send keypad tone.');
    } finally {
      setSendingDtmf(false);
    }
  };

  // Subtle room ambience strictly during live AI Voice Agent calls (never during Cloned Voice calls)
  useEffect(() => {
    const shouldPlayAmbience =
      Boolean(activeCall) &&
      callVoiceMode === 'voice-agent' &&
      Boolean(selectedCallAgent?.ambience && selectedCallAgent.ambience !== 'none');
    if (shouldPlayAmbience && selectedCallAgent?.ambience) {
      agentCallAmbienceRef.current?.stop();
      agentCallAmbienceRef.current = startAgentAmbience(selectedCallAgent.ambience);
    } else if (agentCallAmbienceRef.current) {
      agentCallAmbienceRef.current.stop();
      agentCallAmbienceRef.current = null;
    }
    return () => {
      if (agentCallAmbienceRef.current) {
        agentCallAmbienceRef.current.stop();
        agentCallAmbienceRef.current = null;
      }
    };
  }, [activeCall?.providerCallId, callVoiceMode, selectedCallAgent?.ambience]);

  const handleAgentTakeOverLive = () => {
    // STRICTLY AI Agent mode only
    if (callVoiceMode !== 'voice-agent' || !activeCall || agentTakenOver) return;
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      liveWsRef.current.send(JSON.stringify({ type: 'agent_takeover' }));
    }
    setAgentTakenOver(true);
    setAgentThinking(false);
    setAgentEscalationNotice(
      'You took over live — AI Agent is paused and your microphone is connected to the caller.',
    );
    if (!micRecording) {
      void startLiveMicSession();
    }
  };

  const handleAgentTransferToHuman = async (e: React.FormEvent) => {
    e.preventDefault();
    // STRICTLY AI Agent mode only
    if (
      callVoiceMode !== 'voice-agent' ||
      !activeCall ||
      activeCall.mode !== 'pstn' ||
      transferringAgentCall
    ) {
      return;
    }
    const target = agentTransferPhoneInput.trim();
    if (!target) {
      setAgentEscalationNotice('Enter a valid E.164 specialist phone number to transfer.');
      return;
    }
    setTransferringAgentCall(true);
    setAgentEscalationNotice('');
    try {
      const token = await getToken();
      const resp = await fetch('/api/agents/transfer-call', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          callSid: activeCall.providerCallId,
          targetPhone: target,
          agentName: selectedCallAgent?.name || 'AI Agent',
        }),
      });
      const data = await readJsonResponse<{ ok?: boolean; targetPhone?: string; error?: string }>(resp);
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || 'Could not transfer call.');
      }
      agentTransferredRef.current = true;
      setAgentTransferred(true);
      setShowAgentTransferBox(false);
      setAgentEscalationNotice(`Transferred live call to specialist ${data.targetPhone || target}.`);
    } catch (err) {
      setAgentEscalationNotice(err instanceof Error ? err.message : 'Call transfer failed.');
    } finally {
      setTransferringAgentCall(false);
    }
  };

  const runPostCallAgentWrapUp = async (params: {
    agent: VoiceAgentConfig;
    turns: Array<{ speaker: 'caller' | 'agent'; text: string }>;
    recipientPhone: string;
    recipientName: string;
    isPstnCall: boolean;
    durationSec: number;
    transferredToHuman: boolean;
  }) => {
    const {
      agent,
      turns,
      recipientPhone,
      recipientName,
      isPstnCall,
      durationSec,
      transferredToHuman,
    } = params;
    const safetyCfg = agentSafetyRef.current;
    const shouldSummarize = safetyCfg?.autoSummarizeEnabled !== false;
    const shouldAutoSms =
      isPstnCall &&
      Boolean(recipientPhone.trim()) &&
      Boolean(safetyCfg?.autoFollowUpSmsMasterEnabled) &&
      Boolean(agent.autoFollowUpSmsEnabled);

    if (!shouldSummarize && !shouldAutoSms) return;

    try {
      const token = await getToken();
      let extractedSummary: AgentCallSummary | null = null;

      if (shouldSummarize && turns.length > 0) {
        const resp = await fetch('/api/agents/summarize-call', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            agentId: agent.id,
            agentName: agent.name,
            callerPhone: recipientPhone,
            durationSec,
            transferredToHuman,
            piiRedactionEnabled: safetyCfg?.piiRedactionEnabled !== false,
            transcript: turns.map((t) => ({
              speaker: t.speaker === 'caller' ? recipientName || 'Caller' : agent.name,
              text: t.text,
            })),
          }),
        });
        const data = await readJsonResponse<{ ok?: boolean; summary?: AgentCallSummary }>(resp);
        if (resp.ok && data.summary) {
          extractedSummary = data.summary;
        }
      }

      let smsSent = false;
      if (shouldAutoSms) {
        const smsBody = renderFollowUpSmsTemplate(agent.autoFollowUpSmsTemplate, {
          callerName: extractedSummary?.callerName || recipientName || 'there',
          agentName: agent.name,
          summary: extractedSummary?.summary || 'Thanks for speaking with us today',
          bookedTime: extractedSummary?.bookedTime || '',
        });
        const fromLine =
          agent.phoneNumber &&
          agent.phoneNumber !== 'Unassigned line' &&
          agent.phoneNumber !== 'Workspace default line'
            ? agent.phoneNumber
            : undefined;
        const smsResp = await fetch('/api/sms/send', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            toPhone: recipientPhone,
            fromNumber: fromLine,
            contactName: extractedSummary?.callerName || recipientName || recipientPhone,
            body: smsBody,
          }),
        });
        if (smsResp.ok) {
          smsSent = true;
        }
      }

      let webhookDelivered = false;
      if (
        extractedSummary &&
        agent.postCallWebhookEnabled &&
        agent.postCallWebhookUrl?.trim()
      ) {
        try {
          const whResp = await fetch('/api/agents/fire-webhook', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              webhookUrl: agent.postCallWebhookUrl.trim(),
              webhookSecret: agent.postCallWebhookSecret || '',
              agentId: agent.id,
              agentName: agent.name,
              summary: extractedSummary,
              transcript: extractedSummary.transcript || [],
            }),
          });
          if (whResp.ok) {
            webhookDelivered = true;
          }
        } catch {
          // Non-fatal webhook failure
        }
      }

      if (extractedSummary && onSaveAgents) {
        const finalSummary: AgentCallSummary = {
          ...extractedSummary,
          followUpSmsSent: smsSent,
          webhookDelivered,
          durationSec,
          transferredToHuman,
        };
        const currentAgents = agentsRef.current;
        const updated = currentAgents.map((a) =>
          a.id === agent.id
            ? {
                ...a,
                recentSummaries: [finalSummary, ...(a.recentSummaries || [])].slice(0, 20),
                updatedAt: new Date().toISOString(),
              }
            : a,
        );
        onSaveAgents(updated);
      }
    } catch {
      // Non-fatal post-call automation error
    }
  };

  const handleEndCall = async () => {
    const callToEnd = activeCall;
    if (!callToEnd) return;
    const wasAgentCall = callVoiceModeRef.current === 'voice-agent';
    const agentSnapshot = selectedCallAgentRef.current;
    const turnsSnapshot = [...agentLiveTurnsRef.current];
    const wasTransferred = agentTransferredRef.current;
    if (agentCallAmbienceRef.current) {
      agentCallAmbienceRef.current.stop();
      agentCallAmbienceRef.current = null;
    }
    stopOutboundRing();
    stopLiveMicSession();
    activeCallRef.current = null;
    closeLiveWs();
    playHangupTone();
    pendingOpeningClipRef.current = null;
    const wasConnected = callToEnd.phase === 'connected';
    const durationSec = wasConnected
      ? Math.max(1, Math.floor((Date.now() - callToEnd.startedAt) / 1000))
      : 0;
    try {
      const token = await getToken();
      await fetch(`/api/calls/${encodeURIComponent(callToEnd.providerCallId)}/hangup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      await safeUpdateCallLog(
        callToEnd.logId,
        wasConnected
          ? {
              status: callToEnd.mode === 'pstn' ? 'completed' : 'local-preview',
              durationSec,
            }
          : {
              status: callToEnd.mode === 'pstn' ? 'failed' : 'local-preview',
              durationSec: 0,
              estimatedCostCents: 0,
            },
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error ending call.');
    } finally {
      setTwilioStreamConnected(false);
      setActiveCall(null);
      setConversionDelayMs(null);
      setLastSpokenText('');
      setDtmfSentHistory('');
      setEngineNotice('');
      setAgentTakenOver(false);
      setAgentTransferred(false);
      agentTransferredRef.current = false;
      setShowAgentTransferBox(false);
      setAgentEscalationNotice('');
      setCallOnHold(false);
      setConnectingSlowWarn(false);
    }
    if (wasAgentCall && agentSnapshot && turnsSnapshot.length >= 2) {
      void runPostCallAgentWrapUp({
        agent: agentSnapshot,
        turns: turnsSnapshot,
        recipientPhone: callToEnd.phone || '',
        recipientName: callToEnd.name || '',
        isPstnCall: callToEnd.mode === 'pstn',
        durationSec,
        transferredToHuman: wasTransferred,
      });
    }
  };

  // Reset to page 1 whenever search, type filter, or calendar dates change
  useEffect(() => {
    setHistoryPage(1);
  }, [searchQuery, statusFilter, historyFromDate, historyToDate]);

  // Load server-paginated & calendar-date-filtered call history (25 per page, supports arbitrarily old history)
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setHistoryLoading(true);
      try {
        const token = await getToken();
        const params = new URLSearchParams({
          page: String(historyPage),
          pageSize: String(HISTORY_PAGE_SIZE),
          filter: statusFilter,
          tzOffsetMin: String(new Date().getTimezoneOffset()),
        });
        if (historyFromDate) params.set('fromDate', historyFromDate);
        if (historyToDate) params.set('toDate', historyToDate);
        if (searchQuery.trim()) params.set('search', searchQuery.trim());

        const resp = await fetch(`/api/calls/history?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!resp.ok || cancelled) return;
        const data = await readJsonResponse<{
          calls?: CallLog[];
          totalCount?: number;
          totalPages?: number;
        }>(resp);
        if (!cancelled && Array.isArray(data.calls)) {
          setHistoryCalls(data.calls);
          setHistoryTotalCount(typeof data.totalCount === 'number' ? data.totalCount : data.calls.length);
          setHistoryTotalPages(Math.max(1, Number(data.totalPages || 1)));
        }
      } catch {
        // Fallback to local callLogs memo below if offline
      } finally {
        if (!cancelled) setHistoryLoading(false);
      }
    }, searchQuery.trim() ? 220 : 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    getToken,
    historyPage,
    statusFilter,
    historyFromDate,
    historyToDate,
    searchQuery,
    callLogs.length,
    callLogs[0]?.id,
    callLogs[0]?.status,
    callLogs[0]?.durationSec,
  ]);

  const localFilteredCalls = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return callLogs.filter((call) => {
      if (statusFilter === 'pstn' && call.telephonyProvider === 'browser-audio') return false;
      if (statusFilter === 'local-preview' && call.telephonyProvider !== 'browser-audio') return false;
      if (historyFromDate || historyToDate) {
        const dt = call.createdAt ? new Date(call.createdAt) : null;
        if (!dt || Number.isNaN(dt.getTime())) return false;
        const localYmd = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
        if (historyFromDate && localYmd < historyFromDate) return false;
        if (historyToDate && localYmd > historyToDate) return false;
      }
      if (!q) return true;
      return (
        call.contactPhone.toLowerCase().includes(q) ||
        call.contactName.toLowerCase().includes(q) ||
        call.scriptText.toLowerCase().includes(q) ||
        call.staffName.toLowerCase().includes(q)
      );
    });
  }, [callLogs, searchQuery, statusFilter, historyFromDate, historyToDate]);

  const displayedCalls = useMemo(() => {
    if (historyCalls !== null) return historyCalls;
    const start = (historyPage - 1) * HISTORY_PAGE_SIZE;
    return localFilteredCalls.slice(start, start + HISTORY_PAGE_SIZE);
  }, [historyCalls, localFilteredCalls, historyPage]);

  const effectiveTotalCount = historyCalls !== null ? historyTotalCount : localFilteredCalls.length;
  const effectiveTotalPages =
    historyCalls !== null
      ? historyTotalPages
      : Math.max(1, Math.ceil(localFilteredCalls.length / HISTORY_PAGE_SIZE));

  const formatYmdLocal = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  const applyQuickDatePreset = (preset: 'all' | 'today' | '7d' | '30d') => {
    if (preset === 'all') {
      setHistoryFromDate('');
      setHistoryToDate('');
      return;
    }
    const now = new Date();
    const toStr = formatYmdLocal(now);
    const from = new Date(now);
    if (preset === '7d') from.setDate(now.getDate() - 6);
    if (preset === '30d') from.setDate(now.getDate() - 29);
    setHistoryFromDate(formatYmdLocal(from));
    setHistoryToDate(toStr);
  };

  const todayYmd = formatYmdLocal(new Date());
  const sevenDaysAgoYmd = (() => {
    const d = new Date();
    d.setDate(d.getDate() - 6);
    return formatYmdLocal(d);
  })();
  const thirtyDaysAgoYmd = (() => {
    const d = new Date();
    d.setDate(d.getDate() - 29);
    return formatYmdLocal(d);
  })();

  const activeDatePreset: 'all' | 'today' | '7d' | '30d' | 'custom' =
    !historyFromDate && !historyToDate
      ? 'all'
      : historyFromDate === todayYmd && historyToDate === todayYmd
        ? 'today'
        : historyFromDate === sevenDaysAgoYmd && historyToDate === todayYmd
          ? '7d'
          : historyFromDate === thirtyDaysAgoYmd && historyToDate === todayYmd
            ? '30d'
            : 'custom';

  const paginationNumbers = useMemo(() => {
    const pages: Array<number | 'ellipsis'> = [];
    if (effectiveTotalPages <= 7) {
      for (let i = 1; i <= effectiveTotalPages; i += 1) pages.push(i);
      return pages;
    }
    pages.push(1);
    if (historyPage > 3) pages.push('ellipsis');
    const start = Math.max(2, historyPage - 1);
    const end = Math.min(effectiveTotalPages - 1, historyPage + 1);
    for (let i = start; i <= end; i += 1) pages.push(i);
    if (historyPage < effectiveTotalPages - 2) pages.push('ellipsis');
    pages.push(effectiveTotalPages);
    return pages;
  }, [historyPage, effectiveTotalPages]);

  const formatCallTimestamp = (iso?: string) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const formatDuration = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const formatHms = (secs: number) => {
    const safe = Math.max(0, Math.floor(secs));
    const h = Math.floor(safe / 3600);
    const m = Math.floor((safe % 3600) / 60);
    const s = safe % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const formatPhonePretty = (raw?: string | null) => {
    const clean = (raw || '').trim();
    if (!clean) return '';
    const digits = clean.replace(/\D/g, '');
    if (digits.length === 10) {
      return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
    }
    if (digits.length === 11 && digits.startsWith('1')) {
      return `(${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
    }
    return clean;
  };

  const handleToggleCallHold = async () => {
    if (!activeCall) return;
    if (!callOnHold) {
      holdPrevMuteRef.current = {
        micMuted: micMutedRef.current,
        speakerMuted: speakerMutedRef.current,
      };
      if (micStreamSessionRef.current?.active && !micMutedRef.current) {
        await handleToggleMicSpeak();
      } else {
        micMutedRef.current = true;
        setMicMuted(true);
      }
      speakerMutedRef.current = true;
      setSpeakerMuted(true);
      syncAudioGains();
      setCallOnHold(true);
    } else {
      const prev = holdPrevMuteRef.current;
      speakerMutedRef.current = prev.speakerMuted;
      setSpeakerMuted(prev.speakerMuted);
      syncAudioGains();
      if (!prev.micMuted) {
        if (micStreamSessionRef.current?.active && micMutedRef.current) {
          await handleToggleMicSpeak();
        } else {
          micMutedRef.current = false;
          setMicMuted(false);
        }
      }
      setCallOnHold(false);
    }
  };

  const APPOINTMENT_TIME_SLOTS = [
    '9:00 AM',
    '10:00 AM',
    '1:00 PM',
    '2:00 PM',
    '4:00 PM',
    '5:00 PM',
  ];

  const upcomingBookingDays = useMemo(() => {
    const list: Array<{
      wk: string;
      dayNum: number;
      monthShort: string;
      ymd: string;
      fullLabel: string;
    }> = [];
    const base = new Date();
    base.setHours(12, 0, 0, 0);
    base.setDate(base.getDate() + bookingDayOffset);
    for (let i = 0; i < 5; i += 1) {
      const d = new Date(base);
      d.setDate(base.getDate() + i);
      const wk = d.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase();
      const monthShort = d.toLocaleDateString('en-US', { month: 'short' });
      const dayNum = d.getDate();
      const ymd = formatYmdLocal(d);
      list.push({
        wk,
        dayNum,
        monthShort,
        ymd,
        fullLabel: `${wk.charAt(0)}${wk.slice(1).toLowerCase()}, ${monthShort} ${dayNum}`,
      });
    }
    return list;
  }, [bookingDayOffset]);

  const activeBookingDay = upcomingBookingDays[selectedApptDayIdx] || upcomingBookingDays[0];

  const resolvedAutoContact = useMemo(() => {
    const rawPhone = (activeCall?.phone || toPhone || '').trim();
    const rawDigits = rawPhone.replace(/\D/g, '');
    const matched = rawDigits
      ? contacts.find((c) => {
          const cd = (c.phone || '').replace(/\D/g, '');
          return cd && (cd === rawDigits || cd.endsWith(rawDigits.slice(-10)) || rawDigits.endsWith(cd.slice(-10)));
        })
      : contacts.find(
          (c) =>
            contactName.trim() &&
            c.name.trim().toLowerCase() === contactName.trim().toLowerCase(),
        );
    const displayName =
      matched?.name || activeCall?.name || contactName.trim() || 'New Caller';
    const displayPhone = matched?.phone || rawPhone || 'No number entered';
    const emailMatch = matched?.notes?.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    return {
      isSaved: Boolean(matched),
      name: displayName,
      phone: displayPhone,
      company: matched?.company || '',
      email: emailMatch ? emailMatch[0] : '',
      initials: getPersonInitials(displayName),
    };
  }, [activeCall?.phone, activeCall?.name, toPhone, contactName, contacts]);

  const handleConfirmAppointment = () => {
    if (callVoiceMode !== 'voice-agent' || !activeBookingDay || !selectedApptSlot) return;
    const entry = {
      id: `appt_${Date.now()}`,
      agentId: selectedCallAgent?.id || 'default',
      dayLabel: activeBookingDay.fullLabel,
      ymd: activeBookingDay.ymd,
      time: selectedApptSlot,
      contactName: resolvedAutoContact.name,
      phone: resolvedAutoContact.phone,
      createdAt: new Date().toISOString(),
    };
    const next = [entry, ...savedAppointments].slice(0, 25);
    setSavedAppointments(next);
    try {
      window.localStorage.setItem('relaytone_agent_appointments_v1', JSON.stringify(next));
    } catch {
      // ignore
    }
    setBookedApptBanner({
      dayLabel: entry.dayLabel,
      time: entry.time,
      contactName: entry.contactName,
      phone: entry.phone,
    });
    if (showBookingModal) {
      setShowBookingModal(false);
    }
  };

  const renderAgentBookingContent = () => (
    <div className="rt-appt-card">
      <div className="rt-appt-head">
        <div className="flex items-center gap-3 min-w-0">
          <span className="rt-appt-icon" aria-hidden="true">
            <Calendar className="w-5 h-5" />
          </span>
          <div className="min-w-0">
            <h4 className="m-0 text-[15.5px] font-bold tracking-[-0.015em] text-[#141133]">
              Book Appointment
            </h4>
            <p className="m-0 text-[12px] text-[#6d718f]">
              Select an available time
            </p>
          </div>
        </div>
        <div className="inline-flex items-center gap-1">
          <button
            type="button"
            className="rt-btn rt-btn-sm px-2 min-w-[30px]"
            aria-label="Previous dates"
            disabled={bookingDayOffset <= 0}
            onClick={() => {
              setBookingDayOffset((prev) => Math.max(0, prev - 5));
              setSelectedApptDayIdx(0);
            }}
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            className="rt-btn rt-btn-sm px-2 min-w-[30px]"
            aria-label="Next dates"
            onClick={() => {
              setBookingDayOffset((prev) => prev + 5);
              setSelectedApptDayIdx(0);
            }}
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Horizontal date strip matching Figma layout */}
      <div className="rt-appt-days" role="radiogroup" aria-label="Select appointment date">
        {upcomingBookingDays.map((day, idx) => {
          const isSelected = idx === selectedApptDayIdx;
          return (
            <button
              key={day.ymd}
              type="button"
              role="radio"
              aria-checked={isSelected}
              className={`rt-appt-day ${isSelected ? 'is-selected' : ''}`}
              onClick={() => setSelectedApptDayIdx(idx)}
            >
              <span className="rt-appt-day-wk">{day.wk}</span>
              <span className="rt-appt-day-num">{day.dayNum}</span>
              <span className="rt-appt-day-dot" aria-hidden="true" />
            </button>
          );
        })}
      </div>

      {/* 2-column time slot grid */}
      <div className="rt-appt-slots" role="radiogroup" aria-label="Select appointment time">
        {APPOINTMENT_TIME_SLOTS.map((slot) => {
          const isSelected = selectedApptSlot === slot;
          return (
            <button
              key={slot}
              type="button"
              role="radio"
              aria-checked={isSelected}
              className={`rt-appt-slot ${isSelected ? 'is-selected' : ''}`}
              onClick={() => setSelectedApptSlot(slot)}
            >
              <span>{slot}</span>
              {isSelected && <span className="rt-appt-slot-sub">Slot Selected</span>}
            </button>
          );
        })}
      </div>

      <button
        type="button"
        className="rt-btn rt-btn-primary w-full justify-center py-2.5 text-[13.5px]"
        onClick={handleConfirmAppointment}
      >
        <Check className="w-4 h-4" />
        Confirm {activeBookingDay?.fullLabel} · {selectedApptSlot}
      </button>

      {bookedApptBanner && (
        <div className="rounded-[12px] border border-[#6344f5]/20 bg-[#eeecff]/70 px-3 py-2 text-[12px] text-[#3c27a8] flex items-center justify-between gap-2">
          <span className="font-semibold">
            Booked: {bookedApptBanner.dayLabel} at {bookedApptBanner.time}
          </span>
          <button
            type="button"
            className="text-[11px] font-bold underline opacity-75 hover:opacity-100"
            onClick={() => setBookedApptBanner(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Auto-populated Contact Card matching Figma screenshot */}
      <div className="rt-auto-contact">
        <div className="flex items-baseline gap-1.5">
          <span className="text-[14px] font-bold text-[#141133]">Contact</span>
          <span className="text-[11.5px] font-medium text-[#7b7f9c]">(Auto-populated)</span>
        </div>

        <div className="rt-auto-contact-card">
          <span className="rt-auto-contact-av">{resolvedAutoContact.initials}</span>
          <div className="min-w-0 flex-1 space-y-1">
            <p className="m-0 text-[14px] font-bold text-[#141133] truncate">
              {resolvedAutoContact.name}
            </p>
            <p className="m-0 text-[12px] text-[#5e6280] flex items-center gap-1.5 tabular-nums truncate">
              <Phone className="w-3 h-3 shrink-0 text-[#7c5cff]" />
              <span>{formatPhonePretty(resolvedAutoContact.phone)}</span>
            </p>
            {(resolvedAutoContact.email || resolvedAutoContact.company) && (
              <p className="m-0 text-[12px] text-[#5e6280] flex items-center gap-1.5 truncate">
                <Building2 className="w-3 h-3 shrink-0 text-[#7c5cff]" />
                <span>{resolvedAutoContact.email || resolvedAutoContact.company}</span>
              </p>
            )}
            <div className="pt-1">
              <span className="inline-flex items-center rounded-full bg-[#eeecff] px-2.5 py-0.5 text-[10.5px] font-bold text-[#5b3df5]">
                {resolvedAutoContact.isSaved ? 'Saved Contact' : 'New Lead'}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  const todayCalls = useMemo(
    () => callLogs.filter((c) => (c.createdAt || "").slice(0, 10) === todayYmd),
    [callLogs, todayYmd],
  );
  const callsTodayCount = todayCalls.length;
  const totalMinutesTalked = useMemo(() => {
    const secs = callLogs.reduce((acc, c) => acc + (Number(c.durationSec) || 0), 0);
    return Math.round(secs / 60);
  }, [callLogs]);
  const answerRatePct = useMemo(() => {
    if (!callLogs.length) return 0;
    const answered = callLogs.filter(
      (c) => c.status === "completed" || c.status === "active" || (c.durationSec || 0) > 0,
    ).length;
    return Math.round((answered / callLogs.length) * 100);
  }, [callLogs]);
  const spentTodayUsd = useMemo(() => {
    const cents = todayCalls.reduce((acc, c) => acc + (Number(c.estimatedCostCents) || 0), 0);
    return (cents / 100).toFixed(2);
  }, [todayCalls]);

  const callStatusMessage = (() => {
    if (errorMsg) return errorMsg;
    if (calling) return "Starting call...";
    if (activeCall) {
      const modeTag =
        callVoiceMode === "normal"
          ? "Normal call · Your real voice"
          : callVoiceMode === "voice-agent"
            ? `Agent · ${selectedCallAgent?.name || "AI Agent"}`
            : workspace?.voiceName || "Cloned voice";
      if (activeCall.phase === "connecting") {
        return connectingSlowWarn
          ? `Taking longer than usual — number may be unreachable or off-network…`
          : `Connecting to carrier · Checking ${activeCall.name || activeCall.phone}…`;
      }
      if (activeCall.phase === "ringing") {
        return `Ringing ${activeCall.name || activeCall.phone} · ${modeTag}`;
      }
      return `Connected · ${formatDuration(elapsedSec)} · ${modeTag}`;
    }
    if (engineNotice) return engineNotice;
    if (sttConfigStatus) return sttConfigStatus;
    return "";
  })();

  const formatCallDurationText = (c: CallLog) => {
    const dir = c.direction === "inbound" ? "Incoming" : "Outgoing";
    if (c.status === "failed") return `${dir}, no answer`;
    const secs = Math.max(0, Number(c.durationSec) || 0);
    if (secs === 0 && c.status === "local-preview") return `${dir}, audio test`;
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${dir}, ${m} min ${String(s).padStart(2, "0")} s`;
  };

  return (
    <div className="rt-grid">
      <audio
        ref={audioRef}
        className="hidden"
        onPlay={() => {
          if (callVoiceModeRef.current === "voice-agent" && activeCallRef.current?.mode === "local-preview") {
            const hasDur = Boolean(
              audioRef.current && Number.isFinite(audioRef.current.duration) && audioRef.current.duration > 0,
            );
            const durMs = hasDur
              ? Math.min(12000, Math.ceil(audioRef.current!.duration * 1000) + 320)
              : 5000;
            const guardUntil = Date.now() + durMs;
            previewDuckUntilRef.current = guardUntil;
            speakerDuckUntilRef.current = guardUntil;
            speakingRef.current = true;
            setSpeaking(true);
            agentBrowserPlayingRef.current = true;
            sendAgentPlaybackState(true, durMs);
          }
        }}
        onEnded={() => {
          if (callVoiceModeRef.current === "voice-agent" && activeCallRef.current?.mode === "local-preview") {
            if (previewSourcesRef.current.size === 0) {
              speakingRef.current = false;
              setSpeaking(false);
              const tailUntil = Date.now() + 200;
              previewDuckUntilRef.current = tailUntil;
              speakerDuckUntilRef.current = tailUntil;
              scheduleAgentPlaybackDone(200);
            }
          } else if (!headsetModeRef.current && activeCallRef.current?.mode === "local-preview") {
            const tailUntil = Date.now() + 900;
            previewDuckUntilRef.current = tailUntil;
            speakerDuckUntilRef.current = tailUntil;
          }
        }}
        onError={() => {
          if (callVoiceModeRef.current === "voice-agent") {
            speakingRef.current = false;
            setSpeaking(false);
            previewDuckUntilRef.current = 0;
            speakerDuckUntilRef.current = 0;
            agentBrowserPlayingRef.current = false;
            sendAgentPlaybackState(false, 60);
          }
        }}
        onPause={() => {
          if (
            callVoiceModeRef.current === "voice-agent" &&
            audioRef.current &&
            !audioRef.current.ended &&
            previewSourcesRef.current.size === 0
          ) {
            speakingRef.current = false;
            setSpeaking(false);
            scheduleAgentPlaybackDone(180);
          }
        }}
      />
      <audio ref={sinkAudioRef} autoPlay playsInline className="hidden" />

      {/* 1. Top KPI strip — exact HTML .card.strip.s12 */}
      <div className="rt-card rt-strip rt-s12">
        <div>
          <small>Calls today</small>
          <p className="rt-big">{callsTodayCount}</p>
        </div>
        <div>
          <small>Minutes talked</small>
          <p className="rt-big">{totalMinutesTalked}</p>
        </div>
        <div>
          <small>Answer rate</small>
          <p className="rt-big">{answerRatePct}%</p>
        </div>
        <div>
          <small>Spent today</small>
          <p className="rt-big">${spentTodayUsd}</p>
        </div>
      </div>

      {/* 2. Primary Live Call Stage & Dialer — Mature Figma Arrangement */}
      <section className="rt-card rt-s7">
        {/* Top bar: Mode selector + Agent-only Book Appointment trigger */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 mb-3.5">
          <div className="rt-tabs" role="tablist" aria-label="Call mode">
            <button
              type="button"
              role="tab"
              aria-selected={callVoiceMode === "voice-agent"}
              disabled={Boolean(activeCall)}
              className={callVoiceMode === "voice-agent" ? "on" : ""}
              onClick={() => {
                setCallVoiceMode("voice-agent");
                if (selectedCallAgent?.greeting && !agentGreeting.trim()) {
                  setAgentGreeting(selectedCallAgent.greeting);
                }
              }}
            >
              AI Agent
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={callVoiceMode === "cloned"}
              disabled={Boolean(activeCall)}
              className={callVoiceMode === "cloned" ? "on" : ""}
              onClick={() => setCallVoiceMode("cloned")}
            >
              Cloned Voice
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={callVoiceMode === "normal"}
              disabled={Boolean(activeCall)}
              className={callVoiceMode === "normal" ? "on" : ""}
              onClick={() => setCallVoiceMode("normal")}
            >
              Normal
            </button>
          </div>

          {/* Book Appointment button — STRICTLY ONLY in AI Agent mode (opens Bottom Sheet on mobile, Dialog on desktop) */}
          {callVoiceMode === "voice-agent" && (
            <button
              type="button"
              className="rt-btn rt-btn-sm"
              style={{
                borderColor: "rgba(99, 68, 245, 0.28)",
                background: bookedApptBanner ? "#eeecff" : "#ffffff",
                color: "#5b3df5",
              }}
              onClick={() => setShowBookingModal(true)}
            >
              <Calendar className="w-3.5 h-3.5" />
              <span>
                {bookedApptBanner
                  ? `${bookedApptBanner.dayLabel} · ${bookedApptBanner.time}`
                  : "Book Appointment"}
              </span>
            </button>
          )}
        </div>

        {/* Mature Figma Live Call Stage Card */}
        <div className="rt-call-stage mb-4">
          <div className="flex items-center justify-between gap-2">
            <span
              className={`rt-live-badge ${
                callOnHold
                  ? "is-hold"
                  : activeCall
                    ? activeCall.phase === "connecting"
                      ? connectingSlowWarn
                        ? "is-hold"
                        : "is-idle"
                      : "is-live"
                    : "is-idle"
              }`}
            >
              <span className="rt-live-dot" aria-hidden="true" />
              {callOnHold
                ? "ON HOLD"
                : activeCall
                  ? activeCall.phase === "connecting"
                    ? connectingSlowWarn
                      ? "NOT RESPONDING"
                      : "CONNECTING"
                    : activeCall.phase === "ringing"
                      ? "RINGING"
                      : "LIVE CALL"
                  : callVoiceMode === "voice-agent"
                    ? selectedCallAgent?.name || "AI AGENT READY"
                    : callVoiceMode === "normal"
                      ? "DIRECT CALL"
                      : "CLONED VOICE"}
            </span>

            <span className="text-[11.5px] font-semibold text-[#6b6f8c]">
              {callVoiceMode === "voice-agent"
                ? previewOnly
                  ? "Audio Test"
                  : "Autonomous"
                : callVoiceMode === "normal"
                  ? "Direct Mic"
                  : workspace?.voiceName || "Cloned Voice"}
            </span>
          </div>

          {/* Stage Header: Call Title + Formatted Number on left, Circular Avatar + 00:00:24 Timer on right */}
          <div className="rt-stage-head">
            <div className="min-w-0">
              <h3 className="rt-stage-title truncate">
                {activeCall
                  ? activeCall.name ||
                    (callVoiceMode === "voice-agent"
                      ? selectedCallAgent?.name || "Incoming Call"
                      : "Live Call")
                  : contactName.trim() ||
                    (callVoiceMode === "voice-agent"
                      ? selectedCallAgent?.name || "AI Agent Call"
                      : callVoiceMode === "normal"
                        ? "Direct Voice Call"
                        : "Cloned Voice Call")}
              </h3>
              <p className="rt-stage-phone truncate">
                {formatPhonePretty(activeCall?.phone || toPhone) ||
                  (callVoiceMode === "voice-agent"
                    ? previewOnly
                      ? "Browser microphone simulation"
                      : "Enter a number below to dial"
                    : callVoiceMode === "normal"
                      ? "Your natural microphone"
                      : "Enter a number below to dial")}
              </p>
            </div>

            <div className="rt-stage-avatar-col">
              <div className="rt-stage-avatar" aria-hidden="true">
                {(() => {
                  const who = activeCall?.name || contactName.trim();
                  const portrait = who ? getContactPortraitUrl(who) : "";
                  if (portrait) return <img src={portrait} alt={who} />;
                  if (who) return getPersonInitials(who);
                  return <User className="w-7 h-7" />;
                })()}
              </div>
              <span className="rt-stage-timer">
                {activeCall?.phase === "connecting"
                  ? "Connecting…"
                  : activeCall?.phase === "ringing"
                    ? "Ringing…"
                    : formatHms(activeCall?.phase === "connected" ? elapsedSec : 0)}
              </span>
            </div>
          </div>

          {/* Clear Call Outcome / Failure Alert Banner (unreachable, busy, declined, no answer) */}
          {!activeCall && callOutcomeAlert && (
            <div
              role="alert"
              className={`mb-3 rounded-[14px] border px-3.5 py-2.5 flex items-start justify-between gap-2.5 ${
                callOutcomeAlert.kind === "no-answer" || callOutcomeAlert.kind === "canceled"
                  ? "border-amber-300/80 bg-amber-50/90 text-amber-950"
                  : "border-rose-300/80 bg-rose-50/90 text-rose-950"
              }`}
            >
              <div className="flex items-start gap-2.5 min-w-0">
                <div
                  className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${
                    callOutcomeAlert.kind === "no-answer" || callOutcomeAlert.kind === "canceled"
                      ? "bg-amber-200/70 text-amber-800"
                      : "bg-rose-200/70 text-rose-700"
                  }`}
                >
                  {callOutcomeAlert.kind === "busy" || callOutcomeAlert.kind === "unreachable" ? (
                    <PhoneOff className="w-3.5 h-3.5" />
                  ) : (
                    <AlertCircle className="w-3.5 h-3.5" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-[12.5px] font-semibold leading-tight">
                      {callOutcomeAlert.title}
                    </span>
                    {callOutcomeAlert.phone && (
                      <span className="text-[11px] font-medium opacity-75">
                        {formatPhonePretty(callOutcomeAlert.phone)}
                      </span>
                    )}
                  </div>
                  <p className="m-0 mt-0.5 text-[12px] leading-snug opacity-90">
                    {callOutcomeAlert.detail}
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Dismiss call alert"
                onClick={() => {
                  setCallOutcomeAlert(null);
                  setErrorMsg("");
                }}
                className="shrink-0 rounded-lg p-1 opacity-70 hover:opacity-100 transition-opacity"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Connecting / Unreachable warning bar while waiting for carrier to confirm phone is ringing */}
          {activeCall?.phase === "connecting" && connectingSlowWarn && (
            <div
              role="status"
              className="mb-3 rounded-[14px] border border-amber-300/80 bg-amber-50/90 px-3.5 py-2 flex items-center gap-2 text-[12px] text-amber-950"
            >
              <AlertCircle className="w-4 h-4 shrink-0 text-amber-700" />
              <span>
                Taking longer than usual — number hasn&apos;t rung yet and may be unreachable or off-network.
              </span>
            </div>
          )}

          {/* Centerpiece Visual: Animated 2-eye rough-gradient orb for AI Agent (no color selector), PTT pad for Cloned PTT, purple waveform for Normal/Cloned Auto */}
          {callVoiceMode === "voice-agent" ? (
            <div className="rt-stage-orb-wrap flex justify-center py-1">
              <AgentVoiceOrb
                state={
                  activeCall
                    ? callOnHold
                      ? "idle"
                      : speaking
                        ? "speaking"
                        : agentThinking
                          ? "thinking"
                          : "listening"
                    : "idle"
                }
                color={agentOrbColor}
                showColorPicker={false}
                audioLevelRef={agentOrbAudioLevelRef}
                size={172}
                agentName={selectedCallAgent?.name || "AI Agent"}
                subtitle={
                  callOnHold
                    ? "Call on hold"
                    : activeCall
                      ? speaking
                        ? "Agent speaking…"
                        : agentThinking
                          ? "Thinking…"
                          : liveCaption
                            ? "Hearing speech…"
                            : activeCall.mode === "local-preview"
                              ? "Listening to your mic"
                              : "Listening to caller"
                      : selectedCallAgent
                        ? selectedCallAgent.voiceEngine === "cloned-voice"
                          ? workspace?.voiceName || "Cloned voice ready"
                          : `${getDeepgramAuraVoiceLabel(selectedCallAgent.auraVoiceModel)} · Ready`
                        : "Select an AI Agent"
                }
              />
            </div>
          ) : callVoiceMode === "cloned" && micControlMode === "ptt" ? (
            <button
              type="button"
              aria-pressed={pttHeld}
              aria-label={pttHeld ? "Transmitting voice, release to send" : "Press and hold to talk"}
              className={`rt-ptt-pad ${pttHeld ? "is-held" : ""}`}
              style={{ marginBottom: 0 }}
              onContextMenu={(e) => e.preventDefault()}
              onDragStart={(e) => e.preventDefault()}
              onPointerDown={(e) => {
                e.preventDefault();
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // ignore
                }
                pttHeldRef.current = true;
                setPttHeld(true);
                unlockAudio();
                if (activeCall) {
                  const activeMic = micStreamSessionRef.current;
                  if (!activeMic?.active) {
                    void startLiveMicSession();
                  } else if (
                    activeMic.stream.getAudioTracks().every((t) => t.readyState === "ended")
                  ) {
                    stopLiveMicSession();
                    void startLiveMicSession();
                  } else if (
                    activeMic.captureCtx &&
                    activeMic.captureCtx.state !== "running" &&
                    activeMic.captureCtx.state !== "closed"
                  ) {
                    void activeMic.captureCtx.resume().catch(() => {});
                  }
                  if (micMutedRef.current) {
                    void handleToggleMicSpeak();
                  }
                  notifyMicActivity(true);
                  syncAudioGains();
                }
              }}
              onPointerUp={(e) => {
                e.preventDefault();
                try {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                } catch {
                  // ignore
                }
                pttHeldRef.current = false;
                setPttHeld(false);
                if (activeCall) {
                  notifyMicActivity(false);
                  syncAudioGains();
                }
                e.currentTarget.blur();
              }}
              onPointerCancel={() => {
                pttHeldRef.current = false;
                setPttHeld(false);
                if (activeCall) {
                  notifyMicActivity(false);
                  syncAudioGains();
                }
              }}
              onLostPointerCapture={() => {
                if (pttHeldRef.current) {
                  pttHeldRef.current = false;
                  setPttHeld(false);
                  if (activeCall) {
                    notifyMicActivity(false);
                    syncAudioGains();
                  }
                }
              }}
            >
              <div className="rt-ptt-stage" aria-hidden="true">
                {/* Left mirrored acoustic wavelength */}
                <div className="rt-ptt-wing rt-ptt-wing-left">
                  {Array.from({ length: 18 }, (_, i) => {
                    const distFromCenter = 17 - i;
                    const envelope = Math.max(0.22, 1 - distFromCenter / 20);
                    const harmonic = 0.55 + Math.abs(Math.sin((i + 1) * 0.72) * Math.cos((i + 1) * 0.31)) * 0.45;
                    const liveBoost = pttHeld ? Math.min(1.35, 0.92 + micLevel * 2.2) : 0.7;
                    const px = Math.round(8 + envelope * harmonic * 38 * liveBoost);
                    return (
                      <span
                        key={`l-${i}`}
                        className="rt-ptt-bar"
                        style={{
                          height: `${Math.min(50, px)}px`,
                          animationDelay: `${(distFromCenter % 8) * 0.06}s`,
                        }}
                      />
                    );
                  })}
                </div>

                {/* Center studio condenser mic trigger orb */}
                <div className="rt-ptt-orb-wrap">
                  <span className="rt-ptt-ring" />
                  <span className="rt-ptt-ring rt-ptt-ring-2" />
                  <span className="rt-ptt-orb">
                    <svg
                      viewBox="0 0 24 24"
                      width="24"
                      height="24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <rect x="9" y="2.5" width="6" height="11" rx="3" />
                      <path d="M9 6.5h2M13 6.5h2M9 9.5h2M13 9.5h2" strokeOpacity="0.65" />
                      <path d="M5.5 10.5a6.5 6.5 0 0 0 13 0" />
                      <path d="M12 17v4M9 21h6" />
                    </svg>
                  </span>
                </div>

                {/* Right mirrored acoustic wavelength */}
                <div className="rt-ptt-wing rt-ptt-wing-right">
                  {Array.from({ length: 18 }, (_, i) => {
                    const distFromCenter = i;
                    const envelope = Math.max(0.22, 1 - distFromCenter / 20);
                    const harmonic = 0.55 + Math.abs(Math.sin((i + 2) * 0.72) * Math.cos((i + 1) * 0.29)) * 0.45;
                    const liveBoost = pttHeld ? Math.min(1.35, 0.92 + micLevel * 2.2) : 0.7;
                    const px = Math.round(8 + envelope * harmonic * 38 * liveBoost);
                    return (
                      <span
                        key={`r-${i}`}
                        className="rt-ptt-bar"
                        style={{
                          height: `${Math.min(50, px)}px`,
                          animationDelay: `${(distFromCenter % 8) * 0.06}s`,
                        }}
                      />
                    );
                  })}
                </div>
              </div>

              <div className="rt-ptt-meta">
                <span>
                  {pttHeld
                    ? activeCall
                      ? "Listening — release to transmit"
                      : "Push-to-talk pressed — start call to transmit"
                    : activeCall
                      ? "Press & hold mic wave to talk"
                      : "Push-to-talk ready · Press & hold"}
                </span>
                <span className="rt-ptt-hint">
                  {pttHeld ? "LIVE TX" : activeCall ? "HOLD SPACE" : "PTT ARMED"}
                </span>
              </div>
            </button>
          ) : (
            <div
              className={`rt-figma-wave ${
                callOnHold
                  ? "is-hold"
                  : activeCall || speaking || micSpeechDetected || callerSpeaking || micLevel > 0.04
                    ? "is-active"
                    : ""
              }`}
              aria-hidden="true"
            >
              {Array.from({ length: 45 }, (_, idx) => {
                const center = 22;
                const dist = Math.abs(idx - center) / center;
                const cluster =
                  0.35 +
                  0.65 * Math.abs(Math.sin(idx * 0.46 + 0.6)) *
                  Math.max(0.22, 1 - dist * 0.72);
                const liveEnergy =
                  !callOnHold && (speaking || callerSpeaking || micSpeechDetected)
                    ? Math.min(1.22, 0.9 + micLevel * 1.4)
                    : !callOnHold && activeCall
                      ? 0.88
                      : 0.68;
                const heightPx = Math.max(8, Math.min(64, Math.round(cluster * 58 * liveEnergy)));
                return (
                  <span
                    key={idx}
                    className="rt-figma-wave-bar"
                    style={{
                      height: `${heightPx}px`,
                      animationDelay: `${(idx % 9) * 0.075}s`,
                    }}
                  />
                );
              })}
            </div>
          )}

          {/* Live Transcript Card matching Figma reference */}
          <div className="rt-transcript-box">
            <div className="rt-transcript-head">
              <span className="inline-flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-[#6344f5]" />
                <span>Live Transcript</span>
              </span>
              <span className="text-[11.5px] font-medium text-[#6344f5]">
                {callOnHold
                  ? "Call on hold"
                  : activeCall
                    ? activeCall.phase === "connecting"
                      ? connectingSlowWarn
                        ? "Not responding…"
                        : "Connecting to carrier…"
                      : activeCall.phase === "ringing"
                        ? "Phone ringing…"
                        : speaking
                          ? callVoiceMode === "voice-agent"
                            ? "Agent speaking…"
                            : "Cloned voice speaking…"
                          : agentThinking
                            ? "Thinking…"
                            : "Listening…"
                    : "Ready"}
              </span>
            </div>

            <div className="rt-transcript-surface">
              {agentLiveTurns.length > 0 || liveCaption || lastSpokenText ? (
                <div className="max-h-32 overflow-y-auto space-y-1.5">
                  {agentLiveTurns.slice(-4).map((turn, idx) => (
                    <div
                      key={`${turn.speaker}-${idx}`}
                      className="flex items-baseline justify-between gap-3 text-[13px] leading-snug"
                    >
                      <p className="m-0 text-[#1b1f3b] min-w-0">
                        <strong className="mr-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#6b6f8c]">
                          {turn.speaker === "agent"
                            ? selectedCallAgent?.name || "Agent"
                            : activeCall?.mode === "local-preview"
                              ? "You"
                              : "Caller"}:
                        </strong>
                        {turn.text}
                      </p>
                      <span className="text-[11px] text-[#8a8ea8] tabular-nums shrink-0">
                        {formatHms(elapsedSec)}
                      </span>
                    </div>
                  ))}
                  {liveCaption && (
                    <div className="flex items-baseline justify-between gap-3 text-[13px] leading-snug text-[#4f5470] italic">
                      <p className="m-0 min-w-0">“{liveCaption}”</p>
                      <span className="text-[11px] text-[#8a8ea8] tabular-nums shrink-0">
                        {formatHms(elapsedSec)}
                      </span>
                    </div>
                  )}
                  {!liveCaption && agentLiveTurns.length === 0 && lastSpokenText && (
                    <div className="flex items-baseline justify-between gap-3 text-[13px] leading-snug text-[#1b1f3b]">
                      <p className="m-0 min-w-0">{lastSpokenText}</p>
                      <span className="text-[11px] text-[#8a8ea8] tabular-nums shrink-0">
                        {formatHms(elapsedSec)}
                      </span>
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex items-baseline justify-between gap-3 text-[13px] text-[#6d718f]">
                  <p className="m-0">
                    {activeCall
                      ? activeCall.phase === "connecting"
                        ? connectingSlowWarn
                          ? "Still trying to reach this number — if it stays unreachable, the call will stop automatically."
                          : "Routing call through carrier — waiting for the recipient's phone to ring."
                        : activeCall.phase === "ringing"
                          ? "Recipient's phone is ringing — waiting for them to pick up."
                          : callVoiceMode === "voice-agent"
                            ? activeCall.mode === "local-preview"
                              ? "Speak into your microphone or type below to test your AI Agent."
                              : "Agent is live on the line and listening for the caller."
                            : "Call connected — speak naturally to stream audio."
                      : callVoiceMode === "voice-agent"
                        ? selectedCallAgent?.greeting ||
                          "Live conversation transcript will appear here once the call connects."
                        : "Live speech and call captions will appear here during your call."}
                  </p>
                  <span className="text-[11px] text-[#9a9eb6] tabular-nums shrink-0">
                    {formatHms(activeCall?.phase === "connected" ? elapsedSec : 0)}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Mature 4-Button Circular Call Action Dock (Mute · Keypad · Hold · End Call / Start Call) */}
          <div className="rt-call-dock" role="group" aria-label="Call controls">
            {/* 1. Mute */}
            <div className="rt-dock-item">
              <button
                type="button"
                className={`rt-dock-circle ${micMuted ? "is-on" : ""}`}
                aria-pressed={micMuted}
                aria-label={micMuted ? "Unmute microphone" : "Mute microphone"}
                onClick={() => {
                  if (activeCall) {
                    void handleToggleMicSpeak();
                  } else {
                    const next = !micMuted;
                    setMicMuted(next);
                    micMutedRef.current = next;
                  }
                }}
              >
                {micMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
              </button>
              <span className="rt-dock-label">{micMuted ? "Unmute" : "Mute"}</span>
            </div>

            {/* 2. Keypad */}
            <div className="rt-dock-item">
              <button
                type="button"
                className={`rt-dock-circle ${showKeypadModal ? "is-on" : ""}`}
                aria-expanded={showKeypadModal}
                aria-label="Open keypad"
                onClick={() => setShowKeypadModal(true)}
              >
                <Grid3x3 className="w-5 h-5" />
              </button>
              <span className="rt-dock-label">Keypad</span>
            </div>

            {/* 3. Hold */}
            <div className="rt-dock-item">
              <button
                type="button"
                className={`rt-dock-circle ${callOnHold ? "is-hold-on" : ""}`}
                disabled={!activeCall}
                aria-pressed={callOnHold}
                aria-label={callOnHold ? "Resume call" : "Hold call"}
                onClick={() => void handleToggleCallHold()}
              >
                {callOnHold ? <Play className="w-5 h-5" /> : <Pause className="w-5 h-5" />}
              </button>
              <span className="rt-dock-label">{callOnHold ? "Resume" : "Hold"}</span>
            </div>

            {/* 4. End Call (red circle when active) / Start Call (indigo circle when idle) */}
            <div className="rt-dock-item">
              {activeCall ? (
                <button
                  type="button"
                  className="rt-dock-circle is-end"
                  aria-label="End call"
                  onClick={() => void handleEndCall()}
                >
                  <PhoneOff className="w-5 h-5" />
                </button>
              ) : (
                <button
                  type="button"
                  className="rt-dock-circle is-start"
                  disabled={calling || (callVoiceMode === "voice-agent" && !selectedCallAgent)}
                  aria-label="Start call"
                  onClick={() => void handleStartCall()}
                >
                  <Phone className="w-5 h-5" />
                </button>
              )}
              <span className="rt-dock-label">
                {activeCall
                  ? "End Call"
                  : calling
                    ? "Starting…"
                    : previewOnly
                      ? "Test Call"
                      : "Start Call"}
              </span>
            </div>
          </div>

          {/* Subtle centered status cue directly under dock — matching Figma "✦ AI is listening..." */}
          <div className="rt-dock-status" role="status">
            <Sparkles className="w-3.5 h-3.5" />
            <span>
              {errorMsg
                ? errorMsg
                : callOnHold
                  ? "Call is on hold…"
                  : activeCall
                    ? activeCall.phase === "connecting"
                      ? connectingSlowWarn
                        ? "Number hasn't rung yet — may be unreachable or off-network…"
                        : "Connecting to carrier — waiting for phone to ring…"
                      : activeCall.phase === "ringing"
                        ? "Phone is ringing — waiting for answer…"
                        : callVoiceMode === "voice-agent"
                          ? agentTransferred
                            ? "Transferred to live specialist"
                            : agentTakenOver
                              ? "Human operator live on call"
                              : speaking
                                ? `${selectedCallAgent?.name || "AI"} is speaking…`
                                : agentThinking
                                  ? "AI is thinking…"
                                  : "AI is listening…"
                          : callVoiceMode === "normal"
                            ? micMuted
                              ? "Microphone muted"
                              : "Direct voice active"
                            : speaking
                              ? "Cloned voice transmitting…"
                              : "Cloned voice ready"
                    : callStatusMessage ||
                      (callVoiceMode === "voice-agent"
                        ? "Select a recipient or tap Start Call to launch AI Agent"
                        : "Enter a number and tap Start Call")}
            </span>
          </div>
        </div>

        {/* AI Agent Live Escalation Bar — STRICTLY AI Agent mode ONLY */}
        {callVoiceMode === "voice-agent" && activeCall && (
          <div className="mb-4 rounded-[14px] border border-[#140f45]/12 bg-white px-3.5 py-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11.5px] font-semibold text-[#140f45]">
                AI Agent Live Escalation
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={agentTakenOver || agentTransferred}
                  onClick={handleAgentTakeOverLive}
                  className={`rt-btn rt-btn-sm ${agentTakenOver ? "rt-btn-lime" : ""} disabled:opacity-60`}
                >
                  {agentTakenOver ? "Human Live (Active)" : "Take Over Live"}
                </button>
                {activeCall.mode === "pstn" && (
                  <button
                    type="button"
                    disabled={agentTransferred || transferringAgentCall}
                    onClick={() => {
                      setAgentTransferPhoneInput(
                        (prev) => prev || selectedCallAgent?.transferPhone || "",
                      );
                      setShowAgentTransferBox((v) => !v);
                    }}
                    className="rt-btn rt-btn-primary rt-btn-sm disabled:opacity-60"
                  >
                    {agentTransferred ? "Transferred to Human" : "Transfer to Real Caller"}
                  </button>
                )}
              </div>
            </div>

            {showAgentTransferBox && activeCall.mode === "pstn" && !agentTransferred && (
              <form
                onSubmit={handleAgentTransferToHuman}
                className="flex flex-wrap items-center gap-2 pt-1.5 border-t border-[#e8e9f1]"
              >
                <input
                  type="tel"
                  value={agentTransferPhoneInput}
                  onChange={(e) => setAgentTransferPhoneInput(e.target.value)}
                  placeholder="Specialist phone (+14155550199)"
                  className="rt-input flex-1 min-w-[180px]"
                />
                <button
                  type="submit"
                  disabled={transferringAgentCall || !agentTransferPhoneInput.trim()}
                  className="rt-btn rt-btn-primary rt-btn-sm disabled:opacity-55"
                >
                  {transferringAgentCall ? "Transferring..." : "Confirm Transfer"}
                </button>
              </form>
            )}

            {agentEscalationNotice && (
              <p className="m-0 text-[11px] font-medium text-[#5b3df5]">
                {agentEscalationNotice}
              </p>
            )}
          </div>
        )}

        {loadedWhatsAppContext && (
          <div className="mb-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-emerald-300">
                WhatsApp Chat Memory Loaded
              </div>
              <p className="text-xs text-[var(--rt-text-2)] mt-1 leading-relaxed break-words">
                {loadedWhatsAppContext}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setLoadedWhatsAppContext('')}
              className="text-xs text-[var(--rt-text-3)] hover:text-[var(--rt-text-1)] shrink-0 px-1.5 py-0.5"
              title="Dismiss memory banner"
            >
              ×
            </button>
          </div>
        )}

        {/* Recipient & Call Setup Fields */}
        <label className="block mb-3">
          <span className="rt-field-label">Quick-pick contact</span>
          <select
            className="rt-input"
            value={contacts.find((c) => c.phone === toPhone)?.id || ""}
            onChange={(e) => handleSelectContact(e.target.value)}
            disabled={Boolean(activeCall)}
          >
            <option value="">Select saved contact</option>
            {contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.phone})
              </option>
            ))}
          </select>
        </label>

        <div className="rt-g">
          <label className="block">
            <span className="rt-field-label">Phone number</span>
            <input
              type="tel"
              className="rt-input"
              value={toPhone}
              onChange={(e) => setToPhone(e.target.value)}
              placeholder="+15552345678"
              disabled={Boolean(activeCall)}
            />
          </label>
          <label className="block">
            <span className="rt-field-label">Recipient name</span>
            <input
              type="text"
              className="rt-input"
              value={contactName}
              onChange={(e) => setContactName(e.target.value)}
              placeholder="Optional"
              disabled={Boolean(activeCall)}
            />
          </label>
        </div>

        {callVoiceMode === "voice-agent" && (
          <label className="block mb-3">
            <span className="rt-field-label">What should the agent handle on this call?</span>
            <input
              type="text"
              className="rt-input"
              value={agentCallGoal}
              onChange={(e) => setAgentCallGoal(e.target.value)}
              placeholder="e.g. Confirm their 3pm appointment tomorrow and answer pricing questions"
              disabled={Boolean(activeCall)}
            />
          </label>
        )}

        {callVoiceMode !== "normal" && (
          <label className="block mb-1">
            <span className="rt-field-label">
              {callVoiceMode === "voice-agent" ? "Opening greeting" : "Opening line (optional)"}
            </span>
            <input
              type="text"
              className="rt-input"
              value={callVoiceMode === "voice-agent" ? agentGreeting : scriptText}
              onChange={(e) => {
                if (callVoiceMode === "voice-agent") {
                  setAgentGreeting(e.target.value);
                } else {
                  setScriptText(e.target.value);
                }
              }}
              placeholder={
                callVoiceMode === "voice-agent"
                  ? selectedCallAgent?.greeting || "Greeting the agent speaks when they answer"
                  : "Leave blank to start straight with live mic"
              }
            />
          </label>
        )}
      </section>

      {/* 3A. Desktop Right Side Panel: STRICTLY AI Agent mode ONLY — Book Appointment + Auto-populated Contact */}
      {callVoiceMode === "voice-agent" && (
        <aside className="rt-card rt-s5 rt-desktop-only-card">
          {renderAgentBookingContent()}
        </aside>
      )}

      {/* 3B. Voice and audio settings — sits beside stage in Cloned/Normal modes, or cleanly full-width below in AI Agent mode */}
      <section className={`rt-card ${callVoiceMode === "voice-agent" ? "rt-s12" : "rt-s5"}`}>
        <h3>Voice and audio</h3>

        <div className="rt-g">
          <label className="block">
            <span className="rt-field-label">Call mode</span>
            <select
              className="rt-input"
              value={callVoiceMode}
              disabled={Boolean(activeCall)}
              onChange={(e) => {
                const next = e.target.value as "normal" | "cloned" | "voice-agent";
                setCallVoiceMode(next);
                if (next === "voice-agent" && selectedCallAgent?.greeting && !agentGreeting.trim()) {
                  setAgentGreeting(selectedCallAgent.greeting);
                }
              }}
            >
              <option value="normal">Normal call (direct voice)</option>
              <option value="cloned">Cloned voice</option>
              <option value="voice-agent">AI Agents</option>
            </select>
          </label>

          <label className="block">
            <span className="rt-field-label">
              {callVoiceMode === "voice-agent" ? "Select AI Agent" : "Active voice"}
            </span>
            {callVoiceMode === "normal" ? (
              <div className="rt-input flex items-center text-[13px] text-[#334155] bg-[#f8fafc]">
                Your real microphone (direct)
              </div>
            ) : callVoiceMode === "cloned" ? (
              <select
                className="rt-input"
                value={workspace?.activeVoiceDocId || clonedVoices[0]?.id || "default"}
                onChange={(e) => {
                  const found = clonedVoices.find((v) => v.id === e.target.value);
                  if (found && onSelectClonedVoice) {
                    void onSelectClonedVoice(found);
                  }
                }}
              >
                {clonedVoices.length > 0 ? (
                  clonedVoices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                    </option>
                  ))
                ) : (
                  <option value="default">{workspace?.voiceName || "My Voice"}</option>
                )}
              </select>
            ) : (
              <select
                className="rt-input"
                value={selectedCallAgent?.id || ""}
                disabled={Boolean(activeCall)}
                onChange={(e) => {
                  setSelectedAgentId(e.target.value);
                  const found = agents.find((a) => a.id === e.target.value);
                  if (found?.greeting) {
                    setAgentGreeting(found.greeting);
                  }
                }}
              >
                {agents.length > 0 ? (
                  agents.map((a) => {
                    const voiceTag =
                      a.voiceEngine === "cloned-voice"
                        ? "Cloned voice"
                        : getDeepgramAuraVoiceLabel(a.auraVoiceModel).replace(" (Relaytone Studio)", " · Studio");
                    const sttTag = a.sttProvider === "assemblyai" ? "AssemblyAI" : "Relaytone Turbo";
                    return (
                      <option key={a.id} value={a.id}>
                        {a.name} — {voiceTag} ({sttTag})
                      </option>
                    );
                  })
                ) : (
                  <option value="">No agents configured</option>
                )}
              </select>
            )}
          </label>

          {callVoiceMode === "cloned" && (
            <>
              <label className="block">
                <span className="rt-field-label">Live voice engine</span>
                <select
                  className="rt-input"
                  value={liveEngine}
                  onChange={(e) => handleSelectEngine(e.target.value as LiveSpeechEngine)}
                >
                  <option value="streaming-stt-tts">Streaming STT + TTS</option>
                  <option value="speech-to-speech">Direct S2S</option>
                  <option value="rvc-stream">Seed-VC / RVC stream</option>
                </select>
              </label>

              <label className="block">
                <span className="rt-field-label">Speech engine</span>
                <select
                  className="rt-input"
                  value={sttProvider}
                  onChange={(e) =>
                    handleSelectSttProvider(e.target.value as "deepgram" | "assemblyai")
                  }
                >
                  <option value="deepgram">Relaytone Turbo STT</option>
                  <option value="assemblyai">AssemblyAI Agent v3</option>
                </select>
              </label>
            </>
          )}

          {(callVoiceMode !== "voice-agent" || previewOnly) && (
            <label className="block">
              <span className="rt-field-label">
                {callVoiceMode === "voice-agent" ? "Test microphone (caller sim)" : "Microphone"}
              </span>
              <select
                className="rt-input"
                value={selectedMicId}
                onChange={(e) => void handleSelectMicDevice(e.target.value)}
              >
                <option value="default">System default mic</option>
                {micDevices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="block">
            <span className="rt-field-label">
              {callVoiceMode === "voice-agent" ? "Monitor audio output" : "Call audio output"}
            </span>
            <select
              className="rt-input"
              value={selectedOutputId}
              onChange={(e) => void handleSelectOutputDevice(e.target.value)}
            >
              <option value="auto">System default</option>
              {outputDevices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {callVoiceMode === "normal" ? (
          <>
            <div className="rt-set">
              <span>Microphone</span>
              <div className="rt-tabs">
                <button
                  type="button"
                  className={!micMuted ? "on" : ""}
                  onClick={() => {
                    if (activeCall) {
                      if (micMuted || !micRecording) void handleToggleMicSpeak();
                    } else {
                      setMicMuted(false);
                      micMutedRef.current = false;
                    }
                  }}
                >
                  Mic on
                </button>
                <button
                  type="button"
                  className={micMuted ? "on" : ""}
                  onClick={() => {
                    if (activeCall) {
                      if (!micMuted && micRecording) void handleToggleMicSpeak();
                    } else {
                      setMicMuted(true);
                      micMutedRef.current = true;
                    }
                  }}
                >
                  Mic off
                </button>
              </div>
            </div>

            {previewOnly && (
              <div className="rt-set">
                <span>Headphone loopback</span>
                <div className="rt-tabs">
                  <button
                    type="button"
                    className={monitorSelfPstn ? "on" : ""}
                    onClick={() => {
                      setMonitorSelfPstn(true);
                      monitorSelfPstnRef.current = true;
                      if (liveWsRef.current?.readyState === WebSocket.OPEN) {
                        liveWsRef.current.send(JSON.stringify({ type: "config", monitorSelf: true }));
                      }
                    }}
                  >
                    On
                  </button>
                  <button
                    type="button"
                    className={!monitorSelfPstn ? "on" : ""}
                    onClick={() => {
                      setMonitorSelfPstn(false);
                      monitorSelfPstnRef.current = false;
                      if (liveWsRef.current?.readyState === WebSocket.OPEN) {
                        liveWsRef.current.send(JSON.stringify({ type: "config", monitorSelf: false }));
                      }
                    }}
                  >
                    Off
                  </button>
                </div>
              </div>
            )}

            <div className="rt-set">
              <span>Voice processing</span>
              <span className="text-[12.5px] font-medium text-[#0e9f76]">
                Direct passthrough (no AI / no cloning)
              </span>
            </div>
          </>
        ) : callVoiceMode === "voice-agent" ? (
          <>
            <div className="rt-set">
              <span>Agent listening</span>
              <span className="text-[12.5px] font-medium text-[#0f172a]">
                {activeCall && sttConfigStatus
                  ? sttConfigStatus
                  : selectedCallAgent?.sttProvider === "assemblyai"
                    ? "AssemblyAI Agent v3 (auto fallback)"
                    : "Relaytone Turbo (auto fallback)"}
              </span>
            </div>

            <div className="rt-set">
              <span>Agent voice</span>
              <span className="text-[12.5px] font-medium text-[#0f172a]">
                {selectedCallAgent?.voiceEngine === "cloned-voice"
                  ? workspace?.voiceName || "Cloned voice"
                  : getDeepgramAuraVoiceLabel(
                      (selectedCallAgent?.auraVoiceModel as DeepgramAuraVoiceId) || "aura-2-thalia-en",
                    )}
              </span>
            </div>

            <div className="rt-set">
              <span>Call handling</span>
              <span className="text-[12.5px] font-medium text-[#0e9f76]">
                100% Autonomous (no mic needed)
              </span>
            </div>
          </>
        ) : (
          <>
            <div className="rt-set">
              <span>Talk mode</span>
              <div className="rt-tabs">
                <button
                  type="button"
                  className={micControlMode === "auto" ? "on" : ""}
                  onClick={() => handleSelectMicControlMode("auto")}
                >
                  Hands-free (auto)
                </button>
                <button
                  type="button"
                  className={micControlMode === "ptt" ? "on" : ""}
                  onClick={() => handleSelectMicControlMode("ptt")}
                >
                  Push-to-talk
                </button>
              </div>
            </div>

            <div className="rt-set">
              <span>Microphone</span>
              <div className="rt-tabs">
                <button
                  type="button"
                  className={!micMuted ? "on" : ""}
                  onClick={() => {
                    if (activeCall) {
                      if (micMuted || !micRecording) void handleToggleMicSpeak();
                    } else {
                      setMicMuted(false);
                      micMutedRef.current = false;
                    }
                  }}
                >
                  Mic on
                </button>
                <button
                  type="button"
                  className={micMuted ? "on" : ""}
                  onClick={() => {
                    if (activeCall) {
                      if (!micMuted && micRecording) void handleToggleMicSpeak();
                    } else {
                      setMicMuted(true);
                      micMutedRef.current = true;
                    }
                  }}
                >
                  Mic off
                </button>
              </div>
            </div>

            <div className="rt-set">
              <span>Noise isolation</span>
              <div className="rt-tabs">
                <button
                  type="button"
                  className={s2sNoiseIsolation ? "on" : ""}
                  onClick={() => {
                    if (!s2sNoiseIsolation) handleToggleS2sNoiseIsolation();
                  }}
                >
                  On
                </button>
                <button
                  type="button"
                  className={!s2sNoiseIsolation ? "on" : ""}
                  onClick={() => {
                    if (s2sNoiseIsolation) handleToggleS2sNoiseIsolation();
                  }}
                >
                  Off
                </button>
              </div>
            </div>
          </>
        )}

        <div className="rt-set">
          <span>Routing</span>
          <div className="rt-tabs">
            <button
              type="button"
              className={!previewOnly ? "on" : ""}
              disabled={Boolean(activeCall)}
              onClick={() => setPreviewOnly(false)}
            >
              Call server
            </button>
            <button
              type="button"
              className={previewOnly ? "on" : ""}
              disabled={Boolean(activeCall)}
              onClick={() => setPreviewOnly(true)}
            >
              Audio test
            </button>
          </div>
        </div>
      </section>

      {/* 4. Mid-call console — Hidden for Normal Call, Autonomous Console for AI Agents, Unchanged for Cloned Voice */}
      {callVoiceMode !== "normal" && (
        <section className="rt-card rt-s12">
          <h3>
            {callVoiceMode === "voice-agent"
              ? previewOnly
                ? "AI Agent test console"
                : "Autonomous AI Agent console"
              : "Mid-call voice console"}
          </h3>
          <label className="block mb-3">
            <span className="rt-field-label">
              {callVoiceMode === "voice-agent"
                ? activeCall?.mode === "local-preview" || previewOnly
                  ? "Speak into your mic or type as the caller"
                  : "Whisper instruction to agent (optional — you don't need to speak)"
                : "Type a line to speak"}
            </span>
            <input
              type="text"
              className="rt-input"
              value={livePhrase}
              onChange={(e) => setLivePhrase(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && livePhrase.trim() && activeCall) {
                  e.preventDefault();
                  void handleMidCallSpeak(livePhrase);
                }
              }}
              placeholder={
                callVoiceMode === "voice-agent"
                  ? activeCall?.mode === "local-preview" || previewOnly
                    ? "Type what a customer would say (e.g. What are your hours?)"
                    : "e.g. Offer 10% off or ask for their email address"
                  : "Say this in my voice"
              }
            />
          </label>

          <div className="rt-bar">
            <button
              type="button"
              className="rt-btn rt-btn-primary"
              disabled={!activeCall || !livePhrase.trim() || (callVoiceMode !== "voice-agent" && speaking)}
              onClick={() => void handleMidCallSpeak(livePhrase)}
            >
              {callVoiceMode === "voice-agent"
                ? activeCall?.mode === "local-preview" || previewOnly
                  ? "Send as caller"
                  : "Instruct agent"
                : speaking
                  ? "Speaking..."
                  : "Speak"}
            </button>
            {callVoiceMode !== "voice-agent" && (
              <>
                <button
                  type="button"
                  className="rt-btn"
                  disabled={!activeCall || !speaking}
                  onClick={handleBargeIn}
                >
                  Interrupt cloned voice
                </button>
                {activeCall && micRecording && !micMuted && (
                  <button
                    type="button"
                    className="rt-btn"
                    onClick={handleManualSendMicNow}
                  >
                    Send mic now
                  </button>
                )}
              </>
            )}
          </div>

          {(agentLiveTurns.length > 0 || liveCaption || lastSpokenText) && (
            <div className="mt-4">
              {agentLiveTurns.slice(-6).map((turn, idx) => (
                <p
                  key={`${turn.speaker}-${idx}`}
                  className={turn.speaker === "agent" ? "rt-msg rt-msg-me" : "rt-msg"}
                >
                  {turn.text}
                </p>
              ))}
              {liveCaption && <p className="rt-msg">{liveCaption}</p>}
              {!liveCaption && lastSpokenText && agentLiveTurns.length === 0 && (
                <p className="rt-msg rt-msg-me">{lastSpokenText}</p>
              )}
            </div>
          )}

          <small className="rt-m block mt-3">
            {callVoiceMode === "voice-agent" ? (
              <>
                Autonomous engine:{" "}
                {activeCall && sttConfigStatus
                  ? sttConfigStatus
                  : selectedCallAgent?.sttProvider === "assemblyai"
                    ? "AssemblyAI Agent v3"
                    : "Relaytone Turbo"}{" "}
                ·{" "}
                {activeCall
                  ? activeCall.mode === "local-preview"
                    ? "Audio test active"
                    : twilioStreamConnected === true
                      ? "Live call stream connected"
                      : "Connecting live call stream"
                  : "Ready for autonomous calls"}
              </>
            ) : (
              <>
                Worker conversion delay (last chunk):{" "}
                {conversionDelayMs !== null
                  ? `${conversionDelayMs} ms`
                  : twilioStreamConnected === true
                    ? "Live stream active"
                    : "shown during a live call"}
              </>
            )}
          </small>
        </section>
      )}

      {/* 5. Call history and activity — exact HTML .card.s12 */}
      <section className="rt-card rt-s12">
        <h3>Call history and activity</h3>

        <label className="block mb-3">
          <span className="rt-field-label">Search calls</span>
          <input
            type="search"
            className="rt-input"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setHistoryPage(1);
            }}
            placeholder="Phone, name or notes"
          />
        </label>

        {displayedCalls.length === 0 ? (
          <p className="rt-m">
            {historyLoading
              ? "Loading call history..."
              : "No calls yet. Start a call above to see activity here."}
          </p>
        ) : (
          <div>
            {displayedCalls.map((c, idx) => {
              const label = c.contactName || c.contactPhone || "Unknown caller";
              const portrait = getContactPortraitUrl(label);
              return (
                <div
                  key={c.id}
                  className={idx === 0 ? "rt-row rt-row-first" : "rt-row"}
                >
                  <span className="rt-av">
                    {portrait ? (
                      <img src={portrait} alt={label} />
                    ) : (
                      getPersonInitials(label)
                    )}
                  </span>
                  <div className="rt-row-who">
                    <b>{label}</b>
                    <small>
                      {formatCallDurationText(c)}
                      {c.createdAt ? ` · ${formatCallTimestamp(c.createdAt)}` : ""}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="rt-btn"
                    onClick={() => {
                      setToPhone(c.contactPhone);
                      setContactName(c.contactName || "");
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                  >
                    Call
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {effectiveTotalPages > 1 && (
          <div className="rt-bar mt-4">
            <button
              type="button"
              className="rt-btn rt-btn-sm"
              disabled={historyPage <= 1 || historyLoading}
              onClick={() => setHistoryPage((p) => Math.max(1, p - 1))}
            >
              Previous
            </button>
            <span className="rt-m">
              Page {historyPage} of {effectiveTotalPages} ({effectiveTotalCount} calls)
            </span>
            <button
              type="button"
              className="rt-btn rt-btn-sm"
              disabled={historyPage >= effectiveTotalPages || historyLoading}
              onClick={() => setHistoryPage((p) => Math.min(effectiveTotalPages, p + 1))}
            >
              Next
            </button>
          </div>
        )}
      </section>

      {/* ResponsiveModal: AI Agent Book Appointment (Bottom Sheet on mobile, Dialog on desktop) — STRICTLY AI Agent mode ONLY */}
      {callVoiceMode === "voice-agent" && (
        <ResponsiveModal
          open={showBookingModal}
          onClose={() => setShowBookingModal(false)}
          title="Book Appointment"
          subtitle="Schedule a follow-up time during or before an AI Agent call"
          size="sm"
        >
          {renderAgentBookingContent()}
        </ResponsiveModal>
      )}

      {/* ResponsiveModal: DTMF Dial Keypad (Bottom Sheet on mobile, Dialog on desktop) */}
      <ResponsiveModal
        open={showKeypadModal}
        onClose={() => setShowKeypadModal(false)}
        title="Dial Keypad"
        subtitle={
          activeCall
            ? dtmfSentHistory
              ? `Live call tones · Sent ${dtmfSentHistory}`
              : "Tap keys to send live DTMF tones"
            : formatPhonePretty(toPhone) || "Enter a phone number"
        }
        size="sm"
      >
        <div className="space-y-3">
          <div className="rounded-[14px] bg-[#f5f6fc] border border-[#140f45]/8 px-4 py-3 text-center">
            <p className="m-0 text-[20px] font-bold tracking-tight text-[#141133] tabular-nums min-h-[28px]">
              {activeCall
                ? dtmfSentHistory || "—"
                : formatPhonePretty(toPhone) || "Enter digits"}
            </p>
          </div>
          <div className="rt-keys">
            {KEYPAD_KEYS.map((k) => (
              <button
                key={k.digit}
                type="button"
                disabled={sendingDtmf}
                onClick={() => void handlePressKeypadKey(k.digit)}
              >
                <span className="block text-[18px] font-bold leading-none">{k.digit}</span>
                {k.sub && (
                  <span className="block text-[9.5px] font-semibold tracking-widest text-[#7c809c] mt-0.5">
                    {k.sub}
                  </span>
                )}
              </button>
            ))}
          </div>
          <div className="flex items-center justify-between gap-2 pt-1">
            <button
              type="button"
              className="rt-btn flex-1 justify-center"
              disabled={!toPhone || Boolean(activeCall)}
              onClick={() => setToPhone((prev) => prev.slice(0, -1))}
            >
              <Delete className="w-4 h-4" />
              Delete digit
            </button>
            <button
              type="button"
              className="rt-btn rt-btn-primary flex-1 justify-center"
              onClick={() => setShowKeypadModal(false)}
            >
              Done
            </button>
          </div>
        </div>
      </ResponsiveModal>
    </div>
  );
}
