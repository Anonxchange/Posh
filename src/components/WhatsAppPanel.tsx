import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioWaveform,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Globe,
  Link2,
  Loader2,
  MessageCircle,
  Mic,
  Pause,
  Phone,
  PhoneIncoming,
  PhoneOff,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings2,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import type {
  AgentSafetySettings,
  ClonedVoice,
  Contact,
  SmsMessage,
  VoiceAgentConfig,
  WhatsAppIncomingCall,
  WorkspaceConfig,
} from '../types';
import { ResponsiveModal } from './ResponsiveModal';
import {
  buildWhatsAppCallMemorySummary,
  getWhatsAppPreviewText,
  parseWhatsAppRichBody,
  WHATSAPP_TARGET_LANGUAGES,
} from '../utils/whatsappVoiceNote';

interface WhatsAppPanelProps {
  workspace: WorkspaceConfig | null;
  contacts: Contact[];
  messages: SmsMessage[];
  agents: VoiceAgentConfig[];
  clonedVoices?: ClonedVoice[];
  safety: AgentSafetySettings;
  onSaveSafety: (next: AgentSafetySettings) => void | Promise<void>;
  getToken: () => Promise<string>;
  onRefreshWorkspace: () => Promise<void>;
  onJumpToCall: (phone: string, name: string, context?: string) => void;
}

interface WhatsAppStatus {
  configured: boolean;
  source?: 'workspace_embedded' | 'workspace_manual' | 'platform_default' | 'none';
  phoneNumberId?: string;
  wabaId?: string;
  displayPhone: string;
  verifiedName?: string;
  tokenHint?: string;
  connectedAt?: string;
  verifyTokenConfigured: boolean;
  webhookUrl: string;
  signalwireVoiceWebhookUrl?: string;
  voiceNotesSupported?: boolean;
  callingSupported?: boolean;
  webhookFields?: string[];
  pendingCallsCount?: number;
  embeddedSignup?: {
    enabled: boolean;
    appId: string;
    configId: string;
  };
  canManageConnection?: boolean;
}

interface MetaFacebookSdk {
  init: (params: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }) => void;
  login: (
    cb: (response: { authResponse?: { code?: string }; status?: string }) => void,
    options: Record<string, unknown>,
  ) => void;
}

declare global {
  interface Window {
    FB?: MetaFacebookSdk;
    fbAsyncInit?: () => void;
  }
}

function loadMetaJsSdk(appId: string): Promise<MetaFacebookSdk> {
  return new Promise((resolve, reject) => {
    if (window.FB) {
      window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version: 'v21.0' });
      resolve(window.FB);
      return;
    }
    const timeout = window.setTimeout(() => {
      reject(new Error('Meta signup script timed out. Check your connection or popup blocker and try again.'));
    }, 12_000);
    window.fbAsyncInit = () => {
      window.clearTimeout(timeout);
      if (window.FB) {
        window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version: 'v21.0' });
        resolve(window.FB);
      } else {
        reject(new Error('Meta SDK failed to initialize.'));
      }
    };
    const existing = document.getElementById('facebook-jssdk');
    if (!existing) {
      const script = document.createElement('script');
      script.id = 'facebook-jssdk';
      script.async = true;
      script.defer = true;
      script.crossOrigin = 'anonymous';
      script.src = 'https://connect.facebook.net/en_US/sdk.js';
      script.onerror = () => {
        window.clearTimeout(timeout);
        reject(new Error('Could not load Meta Embedded Signup SDK.'));
      };
      document.body.appendChild(script);
    }
  });
}

interface VoiceNotePreview {
  clipId: string;
  audioUrl: string;
  durationSec: number;
  voiceLabel: string;
  originalText: string;
  translatedText: string;
  detectedLanguage: string;
  targetLanguage: string;
}

const QUICK_TEMPLATES = [
  { label: 'Follow up', text: 'Hi! Just following up on our recent conversation. How can we help today?' },
  { label: 'Confirm booking', text: 'Hi! Confirming your appointment with us. Reply YES to confirm or let us know if you need another time.' },
  { label: 'Share pricing', text: 'Thanks for reaching out! Tell me which package or city you need and I will send the exact pricing right away.' },
  { label: 'Order update', text: 'Quick update: your request is being processed and we will notify you as soon as it is ready.' },
];

const WAVEFORM_BARS = [32, 68, 48, 86, 56, 94, 42, 74, 62, 88, 50, 78, 40, 84, 60, 44, 72, 36];

function formatDuration(sec?: number): string {
  const s = Math.max(0, Math.round(sec || 0));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

function base64ToBlobUrl(b64: string, mimeType: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return URL.createObjectURL(new Blob([bytes], { type: mimeType || 'audio/ogg' }));
}

export const WhatsAppPanel: React.FC<WhatsAppPanelProps> = ({
  workspace,
  contacts,
  messages,
  agents,
  clonedVoices = [],
  safety,
  onSaveSafety,
  getToken,
  onRefreshWorkspace,
  onJumpToCall,
}) => {
  const [status, setStatus] = useState<WhatsAppStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [selectedPhone, setSelectedPhone] = useState<string>('');
  const [search, setSearch] = useState('');

  // Dual composer mode: Text vs Multilingual Cloned/AI Voice Note
  const [composerMode, setComposerMode] = useState<'text' | 'voice-note'>('voice-note');
  const [draft, setDraft] = useState('');
  const [voiceSource, setVoiceSource] = useState<'cloned' | 'agent'>('cloned');
  const [selectedClonedVoiceId, setSelectedClonedVoiceId] = useState<string>('');
  const [targetLanguage, setTargetLanguage] = useState<string>('auto');

  const [sending, setSending] = useState(false);
  const [generatingPreview, setGeneratingPreview] = useState(false);
  const [draftingAi, setDraftingAi] = useState(false);
  const [savingAutoReply, setSavingAutoReply] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');

  // Mic recording for Voice Note mode
  const [recordingMic, setRecordingMic] = useState(false);
  const [recordSec, setRecordSec] = useState(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);

  // Voice Note Preview & In-Thread Audio Playback
  const [previewClip, setPreviewClip] = useState<VoiceNotePreview | null>(null);
  const [playingId, setPlayingId] = useState<string>('');
  const [loadingClipId, setLoadingClipId] = useState<string>('');
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const clipUrlCacheRef = useRef<Map<string, string>>(new Map());

  // Modals, Per-Workspace Connection & Inbound WhatsApp Calls
  const [showNewModal, setShowNewModal] = useState(false);
  const [showSetupModal, setShowSetupModal] = useState(false);
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [copiedSwWebhook, setCopiedSwWebhook] = useState(false);
  const [newPhone, setNewPhone] = useState('');
  const [newName, setNewName] = useState('');
  const [pendingCalls, setPendingCalls] = useState<WhatsAppIncomingCall[]>([]);
  const [handlingCallId, setHandlingCallId] = useState('');

  // Per-workspace Embedded Signup & Manual BYO Connect state
  const [connectingMeta, setConnectingMeta] = useState(false);
  const [savingManualConn, setSavingManualConn] = useState(false);
  const [disconnectingWa, setDisconnectingWa] = useState(false);
  const [showManualForm, setShowManualForm] = useState(false);
  const [manualPhoneNumberId, setManualPhoneNumberId] = useState('');
  const [manualAccessToken, setManualAccessToken] = useState('');
  const [manualWabaId, setManualWabaId] = useState('');
  const [manualDisplayPhone, setManualDisplayPhone] = useState('');
  const [connModalError, setConnModalError] = useState('');
  const [connModalNotice, setConnModalNotice] = useState('');

  const threadEndRef = useRef<HTMLDivElement | null>(null);

  const waMessages = useMemo(
    () => messages.filter((m) => m.provider === 'whatsapp'),
    [messages],
  );

  // Pick default cloned voice when available
  useEffect(() => {
    if (!selectedClonedVoiceId && clonedVoices.length > 0) {
      const active =
        clonedVoices.find((v) => v.voiceId && v.voiceId === workspace?.voiceId) || clonedVoices[0];
      if (active) setSelectedClonedVoiceId(active.id);
    }
  }, [clonedVoices, selectedClonedVoiceId, workspace?.voiceId]);

  const activeClonedVoice = useMemo(() => {
    if (selectedClonedVoiceId) {
      const match = clonedVoices.find((v) => v.id === selectedClonedVoiceId);
      if (match) return match;
    }
    return clonedVoices[0] || null;
  }, [clonedVoices, selectedClonedVoiceId]);

  const threads = useMemo(() => {
    const map = new Map<
      string,
      {
        phone: string;
        name: string;
        lastMessage: SmsMessage;
        unread: number;
        count: number;
      }
    >();
    const sorted = [...waMessages].sort(
      (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime(),
    );
    for (const msg of sorted) {
      const key = msg.contactPhone || (msg.direction === 'inbound' ? msg.fromPhone : msg.toPhone);
      if (!key) continue;
      const contactMatch = contacts.find((c) => c.phone === key);
      const existing = map.get(key);
      map.set(key, {
        phone: key,
        name: contactMatch?.name || msg.contactName || existing?.name || key,
        lastMessage: msg,
        unread: (existing?.unread || 0) + (msg.direction === 'inbound' ? 1 : 0),
        count: (existing?.count || 0) + 1,
      });
    }
    const list = Array.from(map.values()).sort(
      (a, b) =>
        new Date(b.lastMessage.createdAt || 0).getTime() -
        new Date(a.lastMessage.createdAt || 0).getTime(),
    );
    if (!search.trim()) return list;
    const q = search.trim().toLowerCase();
    return list.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.phone.toLowerCase().includes(q) ||
        getWhatsAppPreviewText(t.lastMessage.body).toLowerCase().includes(q),
    );
  }, [waMessages, contacts, search]);

  useEffect(() => {
    if (!selectedPhone && threads.length > 0) {
      setSelectedPhone(threads[0].phone);
    }
  }, [threads, selectedPhone]);

  const activeThreadMessages = useMemo(() => {
    if (!selectedPhone) return [];
    return waMessages
      .filter(
        (m) =>
          m.contactPhone === selectedPhone ||
          m.fromPhone === selectedPhone ||
          m.toPhone === selectedPhone,
      )
      .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());
  }, [waMessages, selectedPhone]);

  const activeContactName = useMemo(() => {
    if (!selectedPhone) return '';
    const match = contacts.find((c) => c.phone === selectedPhone);
    if (match?.name) return match.name;
    const thread = threads.find((t) => t.phone === selectedPhone);
    return thread?.name || selectedPhone;
  }, [selectedPhone, contacts, threads]);

  // Auto-detect customer's language from the latest inbound voice note or translated message
  const detectedCustomerLanguage = useMemo(() => {
    for (let i = activeThreadMessages.length - 1; i >= 0; i--) {
      const m = activeThreadMessages[i];
      if (m.direction !== 'inbound') continue;
      const parsed = parseWhatsAppRichBody(m.body);
      if (parsed.meta?.detectedLanguage && parsed.meta.detectedLanguage !== 'Unknown') {
        return parsed.meta.detectedLanguage;
      }
    }
    return '';
  }, [activeThreadMessages]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeThreadMessages.length]);

  const loadStatus = async () => {
    setLoadingStatus(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/whatsapp/status', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (resp.ok) {
        const data = (await resp.json()) as WhatsAppStatus;
        setStatus(data);
      }
    } catch {
      // ignore
    } finally {
      setLoadingStatus(false);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  // Poll for incoming WhatsApp calls when Inbound WA Calls is enabled
  useEffect(() => {
    let active = true;
    const pollCalls = async () => {
      try {
        const token = await getToken();
        const resp = await fetch('/api/whatsapp/calls/pending', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (resp.ok && active) {
          const data = (await resp.json()) as { calls?: WhatsAppIncomingCall[] };
          setPendingCalls(Array.isArray(data.calls) ? data.calls : []);
        }
      } catch {
        // ignore transient errors
      }
    };
    void pollCalls();
    if (!safety.whatsappInboundCallsEnabled) return () => { active = false; };
    const id = window.setInterval(() => {
      void pollCalls();
    }, 4500);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [safety.whatsappInboundCallsEnabled, getToken]);

  // Clean up audio & recorder on unmount
  useEffect(() => {
    return () => {
      if (audioElRef.current) {
        audioElRef.current.pause();
        audioElRef.current = null;
      }
      if (recordTimerRef.current) {
        window.clearInterval(recordTimerRef.current);
      }
      for (const url of clipUrlCacheRef.current.values()) {
        URL.revokeObjectURL(url);
      }
    };
  }, []);

  const selectedWaAgent = useMemo(() => {
    if (safety.whatsappAssignedAgentId) {
      const found = agents.find((a) => a.id === safety.whatsappAssignedAgentId);
      if (found) return found;
    }
    return agents.find((a) => a.active) || agents[0] || null;
  }, [agents, safety.whatsappAssignedAgentId]);

  const updateSafetyToggle = async (patch: Partial<AgentSafetySettings>, successNote: string) => {
    setSavingAutoReply(true);
    setErrorMsg('');
    try {
      await onSaveSafety({ ...safety, ...patch });
      setNoticeMsg(successNote);
      window.setTimeout(() => setNoticeMsg(''), 3000);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not update WhatsApp setting.');
    } finally {
      setSavingAutoReply(false);
    }
  };

  const stopAudioPlayback = () => {
    if (audioElRef.current) {
      audioElRef.current.pause();
      audioElRef.current = null;
    }
    setPlayingId('');
  };

  const playAudioClip = async (id: string, clipId?: string, directUrl?: string) => {
    if (playingId === id) {
      stopAudioPlayback();
      return;
    }
    stopAudioPlayback();
    setErrorMsg('');
    let url = directUrl || (clipId ? clipUrlCacheRef.current.get(clipId) : undefined);
    if (!url && clipId) {
      setLoadingClipId(id);
      try {
        const token = await getToken();
        const resp = await fetch(`/api/whatsapp/media/${encodeURIComponent(clipId)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!resp.ok) {
          throw new Error('This voice note clip has expired from temporary cache. Transcript is preserved below.');
        }
        const blob = await resp.blob();
        url = URL.createObjectURL(blob);
        clipUrlCacheRef.current.set(clipId, url);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Could not play voice note.');
        setLoadingClipId('');
        return;
      } finally {
        setLoadingClipId('');
      }
    }
    if (!url) {
      setErrorMsg('Audio preview unavailable for this older clip.');
      return;
    }
    const audio = new Audio(url);
    audioElRef.current = audio;
    setPlayingId(id);
    audio.onended = () => setPlayingId('');
    audio.onerror = () => {
      setPlayingId('');
      setErrorMsg('Browser could not decode this OGG/Opus voice note.');
    };
    void audio.play().catch(() => {
      setPlayingId('');
    });
  };

  const buildVoicePayload = () => {
    if (voiceSource === 'agent') {
      return {
        voiceSource: 'agent' as const,
        agentConfig: selectedWaAgent || undefined,
        voiceName: selectedWaAgent ? `${selectedWaAgent.name} (AI Agent)` : 'AI Agent Voice',
      };
    }
    return {
      voiceSource: 'cloned' as const,
      voiceProvider: activeClonedVoice?.voiceProvider || workspace?.voiceProvider || undefined,
      voiceId: activeClonedVoice?.voiceId || workspace?.voiceId || undefined,
      voiceName: activeClonedVoice?.name || workspace?.voiceName || 'My Cloned Voice',
      stylePrompt: activeClonedVoice?.stylePrompt || workspace?.voiceStylePrompt || undefined,
      baseVoiceName: activeClonedVoice?.baseVoiceName || workspace?.baseVoiceName || undefined,
    };
  };

  const handleSendText = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!selectedPhone || !draft.trim() || sending) return;
    setSending(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const token = await getToken();
      const resp = await fetch('/api/whatsapp/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          toPhone: selectedPhone,
          contactName: activeContactName,
          message: draft.trim(),
          targetLanguage: targetLanguage === 'auto' && !detectedCustomerLanguage ? 'original' : targetLanguage,
          customerLanguage: detectedCustomerLanguage || undefined,
        }),
      });
      const data = (await resp.json()) as { ok?: boolean; error?: string; targetLanguage?: string };
      if (!resp.ok) {
        throw new Error(data.error || 'Could not send WhatsApp message.');
      }
      setDraft('');
      setNoticeMsg(
        data.targetLanguage && targetLanguage !== 'original'
          ? `Sent via WhatsApp (${data.targetLanguage}).`
          : 'Sent via WhatsApp.',
      );
      window.setTimeout(() => setNoticeMsg(''), 3000);
      await onRefreshWorkspace();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to send WhatsApp message.');
    } finally {
      setSending(false);
    }
  };

  const handlePreviewVoiceNote = async (recorded?: { audioBase64: string; mimeType: string }) => {
    if (!recorded && !draft.trim()) {
      setErrorMsg('Type a message or record your voice first.');
      return;
    }
    setGeneratingPreview(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const token = await getToken();
      const resp = await fetch('/api/whatsapp/preview-voice-note', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ...(recorded ? recorded : { text: draft.trim() }),
          ...buildVoicePayload(),
          targetLanguage,
          customerLanguage: detectedCustomerLanguage || undefined,
        }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        error?: string;
        clipId?: string;
        audioBase64?: string;
        mimeType?: string;
        durationSec?: number;
        voiceLabel?: string;
        originalText?: string;
        translatedText?: string;
        detectedLanguage?: string;
        targetLanguage?: string;
      };
      if (!resp.ok || !data.clipId || !data.audioBase64) {
        throw new Error(data.error || 'Could not generate voice note preview.');
      }
      const audioUrl = base64ToBlobUrl(data.audioBase64, data.mimeType || 'audio/ogg');
      clipUrlCacheRef.current.set(data.clipId, audioUrl);
      const nextPreview: VoiceNotePreview = {
        clipId: data.clipId,
        audioUrl,
        durationSec: data.durationSec || 4,
        voiceLabel: data.voiceLabel || 'Voice Note',
        originalText: data.originalText || draft.trim(),
        translatedText: data.translatedText || data.originalText || draft.trim(),
        detectedLanguage: data.detectedLanguage || 'English',
        targetLanguage: data.targetLanguage || 'English',
      };
      setPreviewClip(nextPreview);
      if (recorded && data.originalText) {
        setDraft(data.originalText);
      }
      setNoticeMsg(`Voice note ready (${nextPreview.voiceLabel} · ${nextPreview.targetLanguage}). Press Play to listen or Send!`);
      void playAudioClip('preview', nextPreview.clipId, audioUrl);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not synthesize voice note.');
    } finally {
      setGeneratingPreview(false);
    }
  };

  const handleSendVoiceNote = async () => {
    if (!selectedPhone) {
      setErrorMsg('Select or start a WhatsApp conversation first.');
      return;
    }
    if (!previewClip && !draft.trim()) {
      setErrorMsg('Type a message or record your voice to send a voice note.');
      return;
    }
    setSending(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const token = await getToken();
      const resp = await fetch('/api/whatsapp/send-voice-note', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          toPhone: selectedPhone,
          contactName: activeContactName,
          ...(previewClip ? { clipId: previewClip.clipId } : { text: draft.trim() }),
          ...buildVoicePayload(),
          targetLanguage,
          customerLanguage: detectedCustomerLanguage || undefined,
        }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        error?: string;
        clipId?: string;
        audioBase64?: string;
        mimeType?: string;
        targetLanguage?: string;
      };
      if (!resp.ok) {
        throw new Error(data.error || 'Could not send WhatsApp voice note.');
      }
      if (data.clipId && data.audioBase64 && !clipUrlCacheRef.current.has(data.clipId)) {
        clipUrlCacheRef.current.set(data.clipId, base64ToBlobUrl(data.audioBase64, data.mimeType || 'audio/ogg'));
      }
      stopAudioPlayback();
      setPreviewClip(null);
      setDraft('');
      setNoticeMsg(`Native WhatsApp voice note sent (${data.targetLanguage || 'OGG/Opus'}).`);
      window.setTimeout(() => setNoticeMsg(''), 3500);
      await onRefreshWorkspace();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to send WhatsApp voice note.');
    } finally {
      setSending(false);
    }
  };

  const handleToggleMicRecord = async () => {
    if (recordingMic) {
      mediaRecorderRef.current?.stop();
      setRecordingMic(false);
      if (recordTimerRef.current) {
        window.clearInterval(recordTimerRef.current);
        recordTimerRef.current = null;
      }
      return;
    }
    setErrorMsg('');
    setPreviewClip(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferredMime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
      recordedChunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) recordedChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const mimeType = recorder.mimeType || 'audio/webm';
        const blob = new Blob(recordedChunksRef.current, { type: mimeType });
        if (blob.size < 400) {
          setErrorMsg('Recording was too short. Hold or speak for at least 1 second.');
          return;
        }
        const reader = new FileReader();
        reader.onloadend = () => {
          const result = typeof reader.result === 'string' ? reader.result : '';
          const b64 = result.includes(',') ? result.split(',')[1] : result;
          if (b64) {
            void handlePreviewVoiceNote({ audioBase64: b64, mimeType });
          }
        };
        reader.readAsDataURL(blob);
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecordSec(0);
      setRecordingMic(true);
      recordTimerRef.current = window.setInterval(() => {
        setRecordSec((prev) => {
          if (prev >= 59) {
            recorder.stop();
            setRecordingMic(false);
            if (recordTimerRef.current) window.clearInterval(recordTimerRef.current);
            return 60;
          }
          return prev + 1;
        });
      }, 1000);
    } catch {
      setErrorMsg('Microphone permission is required to record a voice note. You can also type text below.');
    }
  };

  const handleAiDraft = async () => {
    if (!selectedWaAgent || draftingAi) return;
    setDraftingAi(true);
    setErrorMsg('');
    try {
      const token = await getToken();
      const lastInbound = [...activeThreadMessages].reverse().find((m) => m.direction === 'inbound');
      const parsedLast = lastInbound ? parseWhatsAppRichBody(lastInbound.body) : null;
      const customerMsg =
        parsedLast?.meta?.originalText ||
        parsedLast?.displayText ||
        draft.trim() ||
        'Greet the customer and ask how we can help.';
      const history = activeThreadMessages.slice(-8).map((m) => {
        const parsed = parseWhatsAppRichBody(m.body);
        return {
          from: m.direction === 'inbound' ? 'caller' : 'agent',
          text: parsed.meta?.originalText || parsed.displayText,
        };
      });
      const resp = await fetch('/api/whatsapp/ai-draft', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          agentConfig: selectedWaAgent,
          customerMessage: customerMsg,
          history,
          targetLanguage:
            targetLanguage === 'auto'
              ? detectedCustomerLanguage || 'original'
              : targetLanguage,
        }),
      });
      const data = (await resp.json()) as { draft?: string; error?: string };
      if (!resp.ok || !data.draft) {
        throw new Error(data.error || 'Could not generate AI reply.');
      }
      setPreviewClip(null);
      setDraft(data.draft);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'AI draft failed.');
    } finally {
      setDraftingAi(false);
    }
  };

  const handleIncomingWaCallAction = async (call: WhatsAppIncomingCall, action: 'accept' | 'reject') => {
    setHandlingCallId(call.callId);
    setErrorMsg('');
    try {
      const token = await getToken();
      const resp = await fetch(`/api/whatsapp/calls/${encodeURIComponent(call.callId)}/${action}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({}),
      });
      if (!resp.ok) {
        const data = (await resp.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || `Could not ${action} WhatsApp call.`);
      }
      setPendingCalls((prev) => prev.filter((c) => c.callId !== call.callId));
      if (action === 'accept') {
        const memory = buildWhatsAppCallMemorySummary({
          contactName: call.contactName,
          detectedLanguage: detectedCustomerLanguage,
          messages: activeThreadMessages.map((m) => ({ direction: m.direction, body: m.body })),
        });
        onJumpToCall(call.fromPhone, call.contactName, memory);
      } else {
        setNoticeMsg(`Declined WhatsApp call from ${call.contactName}.`);
        window.setTimeout(() => setNoticeMsg(''), 3000);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Call action failed.');
    } finally {
      setHandlingCallId('');
    }
  };

  const handleStartNewChat = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newPhone.trim();
    if (!cleaned) return;
    setSelectedPhone(cleaned);
    setShowNewModal(false);
    setNewPhone('');
    setNewName('');
  };

  const handleJumpWithMemory = () => {
    if (!selectedPhone) return;
    const summary = buildWhatsAppCallMemorySummary({
      contactName: activeContactName,
      detectedLanguage: detectedCustomerLanguage,
      messages: activeThreadMessages.map((m) => ({ direction: m.direction, body: m.body })),
    });
    onJumpToCall(selectedPhone, activeContactName, summary);
  };

  const copyWebhook = async () => {
    if (!status?.webhookUrl) return;
    try {
      await navigator.clipboard.writeText(status.webhookUrl);
      setCopiedWebhook(true);
      window.setTimeout(() => setCopiedWebhook(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleConnectWithMeta = async () => {
    const emb = status?.embeddedSignup;
    if (!emb?.enabled || !emb.appId || !emb.configId) {
      setConnModalError(
        'Meta Embedded Signup requires META_APP_ID, META_EMBEDDED_SIGNUP_CONFIG_ID, and WHATSAPP_APP_SECRET on the server. Use "Connect Manually" below right now.',
      );
      setShowManualForm(true);
      return;
    }
    setConnectingMeta(true);
    setConnModalError('');
    setConnModalNotice('');

    let capturedPhoneNumberId = '';
    let capturedWabaId = '';
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== 'https://www.facebook.com' && event.origin !== 'https://web.facebook.com') {
        return;
      }
      try {
        const parsed = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
        if (parsed && parsed.type === 'WA_EMBEDDED_SIGNUP') {
          if (parsed.event === 'FINISH' || parsed.event === 'FINISH_ONLY_WABA') {
            if (parsed.data?.phone_number_id) capturedPhoneNumberId = String(parsed.data.phone_number_id);
            if (parsed.data?.waba_id) capturedWabaId = String(parsed.data.waba_id);
          }
        }
      } catch {
        // Ignore unrelated postMessages
      }
    };
    window.addEventListener('message', onMessage);

    try {
      const fb = await loadMetaJsSdk(emb.appId);
      const authCode = await new Promise<string>((resolve, reject) => {
        fb.login(
          (response) => {
            const code = response?.authResponse?.code;
            if (code) {
              resolve(code);
            } else {
              reject(new Error('Meta signup was cancelled before completing authorization.'));
            }
          },
          {
            config_id: emb.configId,
            response_type: 'code',
            override_default_response_type: true,
            extras: {
              setup: {},
              featureType: '',
              sessionInfoVersion: '2',
            },
          },
        );
      });

      const token = await getToken();
      const resp = await fetch('/api/whatsapp/embedded-signup/complete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          code: authCode,
          phoneNumberId: capturedPhoneNumberId || undefined,
          wabaId: capturedWabaId || undefined,
        }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        error?: string;
        displayPhone?: string;
        verifiedName?: string;
      };
      if (!resp.ok) {
        throw new Error(data.error || 'Could not complete Meta WhatsApp connection.');
      }
      setConnModalNotice(
        `Connected ${data.displayPhone || 'your WhatsApp number'}${data.verifiedName ? ` (${data.verifiedName})` : ''} to this workspace.`,
      );
      await loadStatus();
    } catch (err) {
      setConnModalError(err instanceof Error ? err.message : 'Meta Embedded Signup failed.');
    } finally {
      window.removeEventListener('message', onMessage);
      setConnectingMeta(false);
    }
  };

  const handleSaveManualConnection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualPhoneNumberId.trim() || !manualAccessToken.trim()) {
      setConnModalError('Enter both your Meta Phone Number ID and Access Token.');
      return;
    }
    setSavingManualConn(true);
    setConnModalError('');
    setConnModalNotice('');
    try {
      const token = await getToken();
      const resp = await fetch('/api/whatsapp/connection', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          phoneNumberId: manualPhoneNumberId.trim(),
          accessToken: manualAccessToken.trim(),
          wabaId: manualWabaId.trim() || undefined,
          displayPhone: manualDisplayPhone.trim() || undefined,
        }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        error?: string;
        displayPhone?: string;
        verifiedName?: string;
      };
      if (!resp.ok) {
        throw new Error(data.error || 'Could not verify these WhatsApp credentials with Meta.');
      }
      setManualAccessToken('');
      setShowManualForm(false);
      setConnModalNotice(
        `Verified & connected ${data.displayPhone || manualPhoneNumberId}${data.verifiedName ? ` (${data.verifiedName})` : ''} to this workspace.`,
      );
      await loadStatus();
    } catch (err) {
      setConnModalError(err instanceof Error ? err.message : 'Could not save WhatsApp connection.');
    } finally {
      setSavingManualConn(false);
    }
  };

  const handleDisconnectWhatsApp = async () => {
    setDisconnectingWa(true);
    setConnModalError('');
    setConnModalNotice('');
    try {
      const token = await getToken();
      const resp = await fetch('/api/whatsapp/connection', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) {
        const data = (await resp.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || 'Could not disconnect WhatsApp number.');
      }
      setConnModalNotice('Disconnected your workspace WhatsApp number.');
      await loadStatus();
    } catch (err) {
      setConnModalError(err instanceof Error ? err.message : 'Disconnect failed.');
    } finally {
      setDisconnectingWa(false);
    }
  };

  const isOwnWorkspaceWhatsApp =
    status?.source === 'workspace_embedded' || status?.source === 'workspace_manual';

  return (
    <div className="space-y-4">
      {/* Top Status & Controls Header */}
      <div className="rt-card p-4 sm:p-5 flex flex-col gap-3">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center shrink-0">
              <MessageCircle className="w-5 h-5 text-emerald-400" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-[var(--rt-text-1)]">
                  WhatsApp Business · Voice Notes &amp; Calls
                </h2>
                {loadingStatus ? (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--rt-surface-2)] text-[var(--rt-text-3)]">
                    Checking...
                  </span>
                ) : isOwnWorkspaceWhatsApp ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                    <CheckCircle2 className="w-3 h-3" />
                    {status?.verifiedName ? `${status.verifiedName} · ` : ''}
                    {status?.displayPhone || 'Connected'}
                  </span>
                ) : status?.configured ? (
                  <button
                    type="button"
                    onClick={() => setShowSetupModal(true)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/30 hover:bg-sky-500/25 transition-colors"
                    title="Currently using shared platform number — click to link your own number"
                  >
                    <CheckCircle2 className="w-3 h-3" />
                    Shared Line{status.displayPhone ? ` · ${status.displayPhone}` : ''} · Link Yours
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setShowSetupModal(true)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30 hover:bg-amber-500/25 transition-colors"
                  >
                    <Link2 className="w-3 h-3" />
                    Connect Your WhatsApp
                  </button>
                )}
              </div>
              <p className="text-xs text-[var(--rt-text-3)] mt-0.5">
                Send multilingual Cloned Voice &amp; AI Agent voice notes globally, auto-transcribe inbound audio, and bridge straight into live calls with full chat memory.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {agents.length > 0 && (
              <select
                value={selectedWaAgent?.id || ''}
                onChange={(e) =>
                  void updateSafetyToggle(
                    { whatsappAssignedAgentId: e.target.value },
                    'Assigned AI agent updated for WhatsApp.',
                  )
                }
                disabled={savingAutoReply}
                className="rt-input !h-9 !py-1 text-xs max-w-[180px]"
                title="AI Agent for WhatsApp replies and voice notes"
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    Agent: {a.name}
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              onClick={() => {
                setConnModalError('');
                setConnModalNotice('');
                setShowSetupModal(true);
              }}
              className={
                isOwnWorkspaceWhatsApp
                  ? 'rt-btn-ghost !h-9 text-xs inline-flex items-center gap-1.5'
                  : 'rt-btn-primary !h-9 text-xs inline-flex items-center gap-1.5'
              }
            >
              {isOwnWorkspaceWhatsApp ? (
                <>
                  <Settings2 className="w-3.5 h-3.5" />
                  Manage Number
                </>
              ) : (
                <>
                  <Link2 className="w-3.5 h-3.5" />
                  Connect WhatsApp
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                void loadStatus();
                void onRefreshWorkspace();
              }}
              className="rt-btn-ghost !h-9 !px-2.5 text-xs"
              title="Refresh WhatsApp inbox"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Automation & Inbound Calling Bar */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--rt-border)]">
          <button
            type="button"
            disabled={savingAutoReply}
            onClick={() =>
              void updateSafetyToggle(
                { whatsappAutoReplyEnabled: !safety.whatsappAutoReplyEnabled },
                !safety.whatsappAutoReplyEnabled
                  ? 'WhatsApp AI auto-reply enabled.'
                  : 'WhatsApp AI auto-reply paused.',
              )
            }
            className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-medium border transition-colors ${
              safety.whatsappAutoReplyEnabled
                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                : 'bg-[var(--rt-surface-2)] border-[var(--rt-border)] text-[var(--rt-text-2)] hover:text-[var(--rt-text-1)]'
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            AI Auto-Reply: {safety.whatsappAutoReplyEnabled ? 'ON' : 'OFF'}
          </button>

          <button
            type="button"
            disabled={savingAutoReply}
            onClick={() =>
              void updateSafetyToggle(
                {
                  whatsappVoiceNoteAutoReply: !safety.whatsappVoiceNoteAutoReply,
                  ...(safety.whatsappVoiceNoteAutoReply ? {} : { whatsappAutoReplyEnabled: true }),
                },
                !safety.whatsappVoiceNoteAutoReply
                  ? 'Inbound messages will receive translated AI voice-note replies.'
                  : 'Voice-note auto-reply switched to voice-in / voice-out only.',
              )
            }
            className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-medium border transition-colors ${
              safety.whatsappVoiceNoteAutoReply
                ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                : 'bg-[var(--rt-surface-2)] border-[var(--rt-border)] text-[var(--rt-text-2)] hover:text-[var(--rt-text-1)]'
            }`}
          >
            <AudioWaveform className="w-3.5 h-3.5" />
            Auto-Reply w/ Voice Note: {safety.whatsappVoiceNoteAutoReply ? 'ON' : 'OFF'}
          </button>

          <button
            type="button"
            disabled={savingAutoReply}
            onClick={() =>
              void updateSafetyToggle(
                { whatsappInboundCallsEnabled: !safety.whatsappInboundCallsEnabled },
                !safety.whatsappInboundCallsEnabled
                  ? 'Inbound WhatsApp Voice Calls listener enabled.'
                  : 'Inbound WhatsApp Voice Calls listener paused.',
              )
            }
            className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-medium border transition-colors ${
              safety.whatsappInboundCallsEnabled
                ? 'bg-violet-500/15 border-violet-500/40 text-violet-300'
                : 'bg-[var(--rt-surface-2)] border-[var(--rt-border)] text-[var(--rt-text-2)] hover:text-[var(--rt-text-1)]'
            }`}
          >
            <PhoneIncoming className="w-3.5 h-3.5" />
            Inbound WA Calls: {safety.whatsappInboundCallsEnabled ? 'LISTENING' : 'OFF'}
          </button>

          <span className="text-[11px] text-[var(--rt-text-3)] ml-auto hidden sm:inline">
            Works globally · Zero regional calling restrictions on voice notes
          </span>
        </div>
      </div>

      {/* Live Inbound WhatsApp Call Alert Banner */}
      {pendingCalls.length > 0 && (
        <div className="space-y-2">
          {pendingCalls.map((call) => (
            <div
              key={call.callId}
              className="rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
            >
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-full bg-emerald-500/25 border border-emerald-400/40 flex items-center justify-center animate-pulse">
                  <PhoneIncoming className="w-4 h-4 text-emerald-300" />
                </div>
                <div>
                  <div className="text-sm font-semibold text-emerald-100">
                    Incoming WhatsApp Voice Call · {call.contactName}
                  </div>
                  <div className="text-xs text-emerald-200/80">
                    {call.fromPhone} · {call.hasSdpOffer ? 'WebRTC SDP offer received' : 'Signaling ready'}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={handlingCallId === call.callId}
                  onClick={() => void handleIncomingWaCallAction(call, 'accept')}
                  className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold text-xs transition-colors"
                >
                  <Phone className="w-3.5 h-3.5" />
                  Accept &amp; Open Dialer
                </button>
                <button
                  type="button"
                  disabled={handlingCallId === call.callId}
                  onClick={() => void handleIncomingWaCallAction(call, 'reject')}
                  className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-xs font-medium transition-colors"
                >
                  <PhoneOff className="w-3.5 h-3.5" />
                  Decline
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {errorMsg && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-300 flex items-center justify-between gap-2">
          <span>{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg('')} className="text-rose-200 hover:text-white">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {noticeMsg && (
        <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-300">
          {noticeMsg}
        </div>
      )}

      {/* Main Split Inbox */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 min-h-[580px]">
        {/* Left: Conversations List */}
        <div className="lg:col-span-4 rt-card flex flex-col overflow-hidden">
          <div className="p-3 border-b border-[var(--rt-border)] flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-[var(--rt-text-3)] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search WhatsApp chats..."
                className="rt-input !h-9 !pl-8 text-xs w-full"
              />
            </div>
            <button
              type="button"
              onClick={() => setShowNewModal(true)}
              className="rt-btn-primary !h-9 !px-3 text-xs inline-flex items-center gap-1 shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              New
            </button>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-[var(--rt-border)] max-h-[540px]">
            {threads.length === 0 ? (
              <div className="p-6 text-center space-y-2.5">
                <MessageCircle className="w-8 h-8 text-emerald-400/50 mx-auto" />
                <p className="text-xs font-medium text-[var(--rt-text-1)]">No WhatsApp chats yet</p>
                <p className="text-[11px] text-[var(--rt-text-3)] leading-relaxed">
                  Start a chat to send translated Cloned Voice notes or test your voice note preview right now.
                </p>
                <button
                  type="button"
                  onClick={() => setShowNewModal(true)}
                  className="rt-btn-primary !h-8 text-xs mt-1"
                >
                  Start WhatsApp Chat
                </button>
              </div>
            ) : (
              threads.map((t) => {
                const isSelected = t.phone === selectedPhone;
                const parsedLast = parseWhatsAppRichBody(t.lastMessage.body);
                return (
                  <button
                    key={t.phone}
                    type="button"
                    onClick={() => {
                      setSelectedPhone(t.phone);
                      setPreviewClip(null);
                    }}
                    className={`w-full text-left px-3.5 py-3 transition-colors flex items-start gap-3 ${
                      isSelected
                        ? 'bg-emerald-500/10 border-l-2 border-l-emerald-400'
                        : 'hover:bg-[var(--rt-surface-2)]'
                    }`}
                  >
                    <div className="w-9 h-9 rounded-full bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-xs font-semibold text-emerald-300 shrink-0">
                      {(t.name || t.phone).slice(0, 2).toUpperCase()}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--rt-text-1)] truncate">
                          {t.name}
                        </span>
                        <span className="text-[10px] text-[var(--rt-text-3)] shrink-0">
                          {t.lastMessage.createdAt
                            ? new Date(t.lastMessage.createdAt).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                              })
                            : ''}
                        </span>
                      </div>
                      <div className="text-[11px] text-[var(--rt-text-3)] truncate mt-0.5 flex items-center gap-1">
                        {parsedLast.isVoiceNote && <Mic className="w-3 h-3 text-emerald-400 shrink-0" />}
                        <span className="truncate">
                          {t.lastMessage.direction === 'outbound' ? 'You: ' : ''}
                          {getWhatsAppPreviewText(t.lastMessage.body)}
                        </span>
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right: Active Conversation & Multilingual Voice Note Composer */}
        <div className="lg:col-span-8 rt-card flex flex-col overflow-hidden">
          {!selectedPhone ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
              <div className="w-14 h-14 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-center">
                <AudioWaveform className="w-7 h-7 text-emerald-400" />
              </div>
              <h3 className="text-sm font-semibold text-[var(--rt-text-1)]">
                Multilingual Cloned Voice Notes &amp; WhatsApp Inbox
              </h3>
              <p className="text-xs text-[var(--rt-text-3)] max-w-md leading-relaxed">
                Pick a chat or start a new WhatsApp conversation. Speak or type in English, translate naturally into your customer&apos;s language, and send a native WhatsApp voice note in your own cloned voice or AI agent voice.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowNewModal(true)}
                  className="rt-btn-primary !h-9 text-xs inline-flex items-center gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" />
                  New WhatsApp Chat
                </button>
                <button
                  type="button"
                  onClick={() => setShowSetupModal(true)}
                  className="rt-btn-ghost !h-9 text-xs inline-flex items-center gap-1.5"
                >
                  <Settings2 className="w-3.5 h-3.5" />
                  Cloud API &amp; Calling Setup
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* Thread Header */}
              <div className="px-4 py-3 border-b border-[var(--rt-border)] flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-9 rounded-full bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-xs font-semibold text-emerald-300 shrink-0">
                    {(activeContactName || selectedPhone).slice(0, 2).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-[var(--rt-text-1)] truncate">
                        {activeContactName}
                      </span>
                      {detectedCustomerLanguage && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/30">
                          <Globe className="w-2.5 h-2.5" />
                          Detected: {detectedCustomerLanguage}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-[var(--rt-text-3)] truncate">{selectedPhone}</div>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleJumpWithMemory}
                    className="rt-btn-ghost !h-8 text-xs inline-flex items-center gap-1.5 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/15"
                    title="Open Dialer with this WhatsApp conversation pre-loaded into call memory"
                  >
                    <Phone className="w-3.5 h-3.5" />
                    Call with Chat Memory
                  </button>
                </div>
              </div>

              {/* Message Stream */}
              <div className="flex-1 overflow-y-auto p-4 space-y-3 max-h-[370px] bg-[var(--rt-bg-0)]/30">
                {activeThreadMessages.length === 0 ? (
                  <div className="text-center py-10 space-y-1.5">
                    <p className="text-xs text-[var(--rt-text-2)]">
                      No WhatsApp messages with {activeContactName} yet.
                    </p>
                    <p className="text-[11px] text-[var(--rt-text-3)]">
                      Send a text message or generate a Cloned / AI Voice Note below.
                    </p>
                  </div>
                ) : (
                  activeThreadMessages.map((m) => {
                    const outbound = m.direction === 'outbound';
                    const parsed = parseWhatsAppRichBody(m.body);
                    const meta = parsed.meta;
                    const isPlaying = playingId === m.id;
                    const isLoadingAudio = loadingClipId === m.id;
                    const hasDistinctTranslation =
                      Boolean(meta?.translatedText && meta?.originalText) &&
                      meta!.translatedText!.trim().toLowerCase() !== meta!.originalText.trim().toLowerCase();

                    return (
                      <div key={m.id} className={`flex ${outbound ? 'justify-end' : 'justify-start'}`}>
                        <div
                          className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed ${
                            outbound
                              ? 'bg-emerald-600/25 border border-emerald-500/35 text-[var(--rt-text-1)] rounded-br-sm'
                              : 'bg-[var(--rt-surface-2)] border border-[var(--rt-border)] text-[var(--rt-text-1)] rounded-bl-sm'
                          }`}
                        >
                          {parsed.isVoiceNote && meta ? (
                            <div className="space-y-2 min-w-[235px]">
                              {/* Voice Note Player Row */}
                              <div className="flex items-center gap-2.5">
                                <button
                                  type="button"
                                  onClick={() => void playAudioClip(m.id, meta.clipId)}
                                  disabled={isLoadingAudio}
                                  className="w-8 h-8 rounded-full bg-emerald-500 hover:bg-emerald-400 text-slate-950 flex items-center justify-center shrink-0 transition-colors"
                                  title={isPlaying ? 'Pause voice note' : 'Play voice note'}
                                >
                                  {isLoadingAudio ? (
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  ) : isPlaying ? (
                                    <Pause className="w-3.5 h-3.5" />
                                  ) : (
                                    <Play className="w-3.5 h-3.5 ml-0.5" />
                                  )}
                                </button>
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-end gap-[3px] h-5">
                                    {WAVEFORM_BARS.map((h, i) => (
                                      <span
                                        key={i}
                                        className={`flex-1 rounded-full transition-colors ${
                                          isPlaying ? 'bg-emerald-400' : 'bg-emerald-400/45'
                                        }`}
                                        style={{ height: `${Math.max(22, Math.round((h / 100) * 18))}px` }}
                                      />
                                    ))}
                                  </div>
                                  <div className="flex items-center justify-between text-[10px] text-[var(--rt-text-3)] mt-1">
                                    <span className="truncate">
                                      {meta.voiceLabel || (outbound ? 'Voice Note' : 'Customer Voice')}
                                      {meta.targetLanguage || meta.detectedLanguage
                                        ? ` · ${meta.targetLanguage || meta.detectedLanguage}`
                                        : ''}
                                    </span>
                                    <span className="shrink-0 ml-2">{formatDuration(meta.durationSec)}</span>
                                  </div>
                                </div>
                              </div>

                              {/* Transcript & Translation */}
                              <div className="pt-1.5 border-t border-[var(--rt-border)]/70 space-y-1">
                                <div className="whitespace-pre-wrap break-words text-[12px] text-[var(--rt-text-1)]">
                                  {parsed.displayText}
                                </div>
                                {hasDistinctTranslation && (
                                  <div className="text-[11px] text-[var(--rt-text-3)] italic">
                                    {outbound ? 'You wrote: ' : `Original (${meta.detectedLanguage || 'Source'}): `}
                                    &ldquo;{meta.originalText}&rdquo;
                                  </div>
                                )}
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-1">
                              <div className="whitespace-pre-wrap break-words">{parsed.displayText}</div>
                              {parsed.isTranslatedText && meta && hasDistinctTranslation && (
                                <div className="text-[10.5px] text-[var(--rt-text-3)] pt-1 border-t border-[var(--rt-border)]/60">
                                  <span className="inline-flex items-center gap-1 text-sky-300 mr-1.5">
                                    <Globe className="w-2.5 h-2.5" />
                                    {outbound
                                      ? `Translated to ${meta.targetLanguage}`
                                      : `From ${meta.detectedLanguage || 'Customer'}`}
                                  </span>
                                  <span className="italic">&ldquo;{meta.originalText}&rdquo;</span>
                                </div>
                              )}
                            </div>
                          )}

                          <div className="mt-1.5 flex items-center justify-end gap-1.5 text-[10px] text-[var(--rt-text-3)]">
                            {m.handledByName && outbound && <span>{m.handledByName} ·</span>}
                            <span>
                              {m.createdAt
                                ? new Date(m.createdAt).toLocaleTimeString([], {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })
                                : ''}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
                <div ref={threadEndRef} />
              </div>

              {/* Dual-Mode Composer */}
              <div className="p-3 border-t border-[var(--rt-border)] space-y-2.5 bg-[var(--rt-surface-1)]">
                {/* Mode Switcher + Language + AI Draft */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex items-center rounded-lg bg-[var(--rt-surface-2)] p-0.5 border border-[var(--rt-border)]">
                    <button
                      type="button"
                      onClick={() => setComposerMode('voice-note')}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                        composerMode === 'voice-note'
                          ? 'bg-emerald-500 text-slate-950'
                          : 'text-[var(--rt-text-2)] hover:text-[var(--rt-text-1)]'
                      }`}
                    >
                      <AudioWaveform className="w-3.5 h-3.5" />
                      Cloned / AI Voice Note
                    </button>
                    <button
                      type="button"
                      onClick={() => setComposerMode('text')}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                        composerMode === 'text'
                          ? 'bg-emerald-500 text-slate-950'
                          : 'text-[var(--rt-text-2)] hover:text-[var(--rt-text-1)]'
                      }`}
                    >
                      <MessageCircle className="w-3.5 h-3.5" />
                      Text
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="inline-flex items-center gap-1">
                      <Globe className="w-3.5 h-3.5 text-[var(--rt-text-3)]" />
                      <select
                        value={targetLanguage}
                        onChange={(e) => {
                          setTargetLanguage(e.target.value);
                          setPreviewClip(null);
                        }}
                        className="rt-input !h-7 !py-0 !px-2 text-[11px] max-w-[165px]"
                        title="Target language for translation"
                      >
                        {WHATSAPP_TARGET_LANGUAGES.map((lang) => (
                          <option key={lang.code} value={lang.code}>
                            {lang.code === 'auto' && detectedCustomerLanguage
                              ? `Auto (${detectedCustomerLanguage})`
                              : lang.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    {selectedWaAgent && (
                      <button
                        type="button"
                        onClick={() => void handleAiDraft()}
                        disabled={draftingAi}
                        className="inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1 rounded-md bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 hover:bg-emerald-500/25 transition-colors"
                      >
                        {draftingAi ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Sparkles className="w-3 h-3" />
                        )}
                        AI Draft
                      </button>
                    )}
                  </div>
                </div>

                {/* Voice Source Controls when in Voice Note Mode */}
                {composerMode === 'voice-note' && (
                  <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--rt-surface-2)]/70 border border-[var(--rt-border)] px-3 py-2">
                    <span className="text-[11px] text-[var(--rt-text-3)] font-medium">Speak as:</span>
                    <button
                      type="button"
                      onClick={() => {
                        setVoiceSource('cloned');
                        setPreviewClip(null);
                      }}
                      className={`text-[11px] px-2.5 py-1 rounded-md border transition-colors ${
                        voiceSource === 'cloned'
                          ? 'bg-emerald-500/20 border-emerald-500/45 text-emerald-200 font-medium'
                          : 'bg-transparent border-[var(--rt-border)] text-[var(--rt-text-2)]'
                      }`}
                    >
                      My Cloned Voice
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setVoiceSource('agent');
                        setPreviewClip(null);
                      }}
                      className={`text-[11px] px-2.5 py-1 rounded-md border transition-colors ${
                        voiceSource === 'agent'
                          ? 'bg-sky-500/20 border-sky-500/45 text-sky-200 font-medium'
                          : 'bg-transparent border-[var(--rt-border)] text-[var(--rt-text-2)]'
                      }`}
                    >
                      AI Agent ({selectedWaAgent?.name || 'Thalia'})
                    </button>

                    {voiceSource === 'cloned' && clonedVoices.length > 0 && (
                      <select
                        value={selectedClonedVoiceId}
                        onChange={(e) => {
                          setSelectedClonedVoiceId(e.target.value);
                          setPreviewClip(null);
                        }}
                        className="rt-input !h-7 !py-0 !px-2 text-[11px] max-w-[160px] ml-auto"
                      >
                        {clonedVoices.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}

                {/* Quick Templates */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                  {QUICK_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.label}
                      type="button"
                      onClick={() => {
                        setDraft(tpl.text);
                        setPreviewClip(null);
                      }}
                      className="text-[11px] px-2.5 py-1 rounded-full bg-[var(--rt-surface-2)] hover:bg-[var(--rt-surface-3)] border border-[var(--rt-border)] text-[var(--rt-text-2)] whitespace-nowrap transition-colors"
                    >
                      {tpl.label}
                    </button>
                  ))}
                </div>

                {/* Live Voice Note Preview Card */}
                {composerMode === 'voice-note' && previewClip && (
                  <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <button
                          type="button"
                          onClick={() => void playAudioClip('preview', previewClip.clipId, previewClip.audioUrl)}
                          className="w-8 h-8 rounded-full bg-emerald-500 hover:bg-emerald-400 text-slate-950 flex items-center justify-center shrink-0"
                        >
                          {playingId === 'preview' ? (
                            <Pause className="w-3.5 h-3.5" />
                          ) : (
                            <Play className="w-3.5 h-3.5 ml-0.5" />
                          )}
                        </button>
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-emerald-200 truncate">
                            Ready to Send · {previewClip.voiceLabel} ({previewClip.targetLanguage})
                          </div>
                          <div className="text-[11px] text-emerald-100/80 truncate">
                            Native WhatsApp OGG/Opus · {formatDuration(previewClip.durationSec)}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          stopAudioPlayback();
                          setPreviewClip(null);
                        }}
                        className="p-1.5 text-[var(--rt-text-3)] hover:text-rose-300"
                        title="Discard preview"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <p className="text-xs text-[var(--rt-text-1)] leading-relaxed bg-[var(--rt-bg-0)]/40 rounded-lg px-2.5 py-1.5">
                      &ldquo;{previewClip.translatedText}&rdquo;
                    </p>
                  </div>
                )}

                {/* Input Row */}
                {composerMode === 'text' ? (
                  <form onSubmit={(e) => void handleSendText(e)} className="flex items-end gap-2">
                    <textarea
                      rows={2}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void handleSendText();
                        }
                      }}
                      placeholder={`Message ${activeContactName} on WhatsApp...`}
                      className="rt-input flex-1 text-xs resize-none !py-2"
                    />
                    <button
                      type="submit"
                      disabled={sending || !draft.trim()}
                      className="rt-btn-primary !h-10 !px-4 text-xs inline-flex items-center gap-1.5 shrink-0"
                    >
                      {sending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                      Send Text
                    </button>
                  </form>
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-end gap-2">
                      <textarea
                        rows={2}
                        value={draft}
                        onChange={(e) => {
                          setDraft(e.target.value);
                          setPreviewClip(null);
                        }}
                        placeholder="Type what you want your Cloned Voice / AI Agent to say — or tap Record Mic to speak in your language and auto-translate..."
                        className="rt-input flex-1 text-xs resize-none !py-2"
                      />
                      <button
                        type="button"
                        onClick={() => void handleToggleMicRecord()}
                        disabled={generatingPreview || sending}
                        className={`!h-10 px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 border transition-colors ${
                          recordingMic
                            ? 'bg-rose-500 text-white border-rose-400 animate-pulse'
                            : 'bg-[var(--rt-surface-2)] hover:bg-[var(--rt-surface-3)] text-[var(--rt-text-1)] border-[var(--rt-border)]'
                        }`}
                        title={recordingMic ? 'Stop recording & synthesize' : 'Record your voice'}
                      >
                        {recordingMic ? (
                          <>
                            <Square className="w-3 h-3 fill-current" />
                            {formatDuration(recordSec)}
                          </>
                        ) : (
                          <>
                            <Mic className="w-3.5 h-3.5 text-emerald-400" />
                            Record
                          </>
                        )}
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        disabled={generatingPreview || sending || recordingMic || !draft.trim()}
                        onClick={() => void handlePreviewVoiceNote()}
                        className="rt-btn-ghost !h-9 !px-3.5 text-xs inline-flex items-center gap-1.5"
                      >
                        {generatingPreview ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Volume2 className="w-3.5 h-3.5 text-emerald-400" />
                        )}
                        {generatingPreview ? 'Synthesizing...' : 'Preview Voice Note'}
                      </button>

                      <button
                        type="button"
                        disabled={sending || generatingPreview || recordingMic || (!previewClip && !draft.trim())}
                        onClick={() => void handleSendVoiceNote()}
                        className="rt-btn-primary !h-9 !px-4 text-xs inline-flex items-center gap-1.5"
                      >
                        {sending ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Send className="w-3.5 h-3.5" />
                        )}
                        {sending ? 'Sending Voice Note...' : 'Send Voice Note'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* New Chat Modal */}
      <ResponsiveModal
        open={showNewModal}
        onClose={() => setShowNewModal(false)}
        title="New WhatsApp Chat"
      >
        <form onSubmit={handleStartNewChat} className="space-y-3">
          {contacts.length > 0 && (
            <div>
              <label className="block text-xs text-[var(--rt-text-2)] mb-1">Pick a saved contact</label>
              <select
                className="rt-input w-full text-xs"
                value=""
                onChange={(e) => {
                  const c = contacts.find((item) => item.id === e.target.value);
                  if (c) {
                    setNewPhone(c.phone);
                    setNewName(c.name);
                  }
                }}
              >
                <option value="">Choose contact...</option>
                {contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.phone})
                  </option>
                ))}
              </select>
            </div>
          )}
          <div>
            <label className="block text-xs text-[var(--rt-text-2)] mb-1">WhatsApp number (E.164)</label>
            <input
              type="tel"
              required
              value={newPhone}
              onChange={(e) => setNewPhone(e.target.value)}
              placeholder="+2348012345678 or +15551234567"
              className="rt-input w-full text-xs"
            />
          </div>
          <div>
            <label className="block text-xs text-[var(--rt-text-2)] mb-1">Contact name (optional)</label>
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. Chinedu Okafor"
              className="rt-input w-full text-xs"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setShowNewModal(false)}
              className="rt-btn-ghost text-xs"
            >
              Cancel
            </button>
            <button type="submit" className="rt-btn-primary text-xs">
              Open Chat
            </button>
          </div>
        </form>
      </ResponsiveModal>

      {/* Per-Workspace Connect WhatsApp Modal (1-Click Meta Embedded Signup + Manual BYO Fallback) */}
      <ResponsiveModal
        open={showSetupModal}
        onClose={() => setShowSetupModal(false)}
        title="Connect Your WhatsApp Business"
      >
        <div className="space-y-4 text-xs text-[var(--rt-text-2)]">
          {connModalError && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
              {connModalError}
            </div>
          )}
          {connModalNotice && (
            <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-300">
              {connModalNotice}
            </div>
          )}

          {/* Active Workspace Connection Card */}
          {isOwnWorkspaceWhatsApp && status && (
            <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 space-y-2">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="inline-flex items-center gap-1.5 text-emerald-300 font-semibold text-xs">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Workspace WhatsApp Connected
                  </div>
                  <div className="text-sm font-semibold text-[var(--rt-text-1)] mt-1">
                    {status.displayPhone}
                    {status.verifiedName ? ` · ${status.verifiedName}` : ''}
                  </div>
                  <div className="text-[11px] text-[var(--rt-text-3)] mt-0.5 space-x-2">
                    <span>Phone ID: {status.phoneNumberId}</span>
                    {status.wabaId && <span>· WABA: {status.wabaId}</span>}
                    {status.tokenHint && <span>· Token: {status.tokenHint}</span>}
                  </div>
                  <div className="text-[10.5px] text-emerald-200/80 mt-1">
                    Mode: {status.source === 'workspace_embedded' ? 'Meta Embedded Signup' : 'Manual Cloud API'} · Credentials encrypted at rest
                  </div>
                </div>
                {status.canManageConnection && (
                  <button
                    type="button"
                    disabled={disconnectingWa}
                    onClick={() => void handleDisconnectWhatsApp()}
                    className="rt-btn-ghost !h-8 !px-2.5 text-[11px] text-rose-300 hover:bg-rose-500/15 border-rose-500/30 shrink-0"
                  >
                    {disconnectingWa ? 'Removing...' : 'Disconnect'}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Primary Flow: 1-Click Meta Embedded Signup */}
          <div className="rounded-xl border border-emerald-500/30 bg-[var(--rt-surface-2)] p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="font-semibold text-[var(--rt-text-1)] text-xs">
                  Option 1 · Connect with Meta (1-Click Recommended)
                </div>
                <p className="text-[11px] text-[var(--rt-text-3)] mt-0.5 leading-relaxed">
                  Log into Facebook Business, verify your own number (or a Relaytone number via SMS/voice OTP), and link it automatically in under 60 seconds.
                </p>
              </div>
            </div>

            {status?.canManageConnection !== false ? (
              <div className="space-y-1.5">
                <button
                  type="button"
                  disabled={connectingMeta}
                  onClick={() => void handleConnectWithMeta()}
                  className="w-full h-10 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 text-slate-950 font-semibold text-xs inline-flex items-center justify-center gap-2 transition-colors"
                >
                  {connectingMeta ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Connecting to Meta...
                    </>
                  ) : (
                    <>
                      <MessageCircle className="w-4 h-4" />
                      {isOwnWorkspaceWhatsApp ? 'Reconnect with Meta' : 'Connect with Meta'}
                    </>
                  )}
                </button>
                {!status?.embeddedSignup?.enabled && (
                  <p className="text-[10.5px] text-amber-300/90 leading-relaxed">
                    Waiting on Meta Tech Provider config (<code className="text-amber-200">META_APP_ID</code> &amp;{' '}
                    <code className="text-amber-200">META_EMBEDDED_SIGNUP_CONFIG_ID</code> on server). You can connect immediately with Option 2 below.
                  </p>
                )}
              </div>
            ) : (
              <p className="text-[11px] text-amber-300">
                Ask your workspace owner or admin to link a WhatsApp Business number.
              </p>
            )}
          </div>

          {/* Instant Fallback: Manual Bring Your Own Cloud API */}
          {status?.canManageConnection !== false && (
            <div className="rounded-xl border border-[var(--rt-border)] bg-[var(--rt-surface-2)]/60 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-semibold text-[var(--rt-text-1)] text-xs">
                    Option 2 · Connect Manually (Bring Your Own Meta Cloud API)
                  </div>
                  <p className="text-[11px] text-[var(--rt-text-3)] mt-0.5">
                    Works today before Meta Tech Provider review. Credentials are verified live with Meta and encrypted per workspace.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowManualForm((v) => !v)}
                  className="rt-btn-ghost !h-7 !px-2.5 text-[11px] shrink-0"
                >
                  {showManualForm ? 'Hide Form' : 'Enter Details'}
                </button>
              </div>

              {showManualForm && (
                <form onSubmit={(e) => void handleSaveManualConnection(e)} className="space-y-2.5 pt-2 border-t border-[var(--rt-border)]">
                  <div>
                    <label className="block text-[11px] text-[var(--rt-text-2)] mb-1">
                      Phone Number ID (from Meta WhatsApp API Setup)
                    </label>
                    <input
                      type="text"
                      required
                      value={manualPhoneNumberId}
                      onChange={(e) => setManualPhoneNumberId(e.target.value)}
                      placeholder="e.g. 123456789012345"
                      className="rt-input w-full text-xs !h-9"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-[var(--rt-text-2)] mb-1">
                      Permanent Access Token (System User Token)
                    </label>
                    <input
                      type="password"
                      required
                      value={manualAccessToken}
                      onChange={(e) => setManualAccessToken(e.target.value)}
                      placeholder="EAAG..."
                      className="rt-input w-full text-xs !h-9"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[11px] text-[var(--rt-text-2)] mb-1">
                        WABA ID (optional)
                      </label>
                      <input
                        type="text"
                        value={manualWabaId}
                        onChange={(e) => setManualWabaId(e.target.value)}
                        placeholder="e.g. 987654321098765"
                        className="rt-input w-full text-xs !h-9"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-[var(--rt-text-2)] mb-1">
                        Display Number (auto-detected)
                      </label>
                      <input
                        type="tel"
                        value={manualDisplayPhone}
                        onChange={(e) => setManualDisplayPhone(e.target.value)}
                        placeholder="+2348012345678"
                        className="rt-input w-full text-xs !h-9"
                      />
                    </div>
                  </div>
                  <div className="flex justify-end pt-1">
                    <button
                      type="submit"
                      disabled={savingManualConn}
                      className="rt-btn-primary !h-9 text-xs inline-flex items-center gap-1.5"
                    >
                      {savingManualConn ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          Verifying with Meta...
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Verify &amp; Connect Number
                        </>
                      )}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          {/* SignalWire Native Inbound WhatsApp Voice Calls Card */}
          <div className="rounded-xl border border-violet-500/30 bg-violet-500/10 p-3.5 space-y-2">
            <div className="font-semibold text-violet-200 text-xs">
              Inbound WhatsApp Voice Calls via SignalWire (AI Agent &amp; Cloned Voice)
            </div>
            <p className="text-[11px] text-[var(--rt-text-2)] leading-relaxed">
              Attach this Compatibility XML URL to your WhatsApp number inside{' '}
              <strong>SignalWire → Integrations → WhatsApp → WhatsApp Numbers → Enable Voice</strong>. Customer WhatsApp calls will ring directly inside Relaytone with your AI Agent or Cloned Voice ready.
            </p>
            <div className="flex items-center gap-2">
              <code className="flex-1 text-[11px] bg-[var(--rt-bg-0)] px-2.5 py-1.5 rounded-lg border border-violet-500/30 truncate">
                {status?.signalwireVoiceWebhookUrl || `${window.location.origin}/api/webhooks/signalwire/call`}
              </code>
              <button
                type="button"
                onClick={async () => {
                  const url =
                    status?.signalwireVoiceWebhookUrl ||
                    `${window.location.origin}/api/webhooks/signalwire/call`;
                  try {
                    await navigator.clipboard.writeText(url);
                    setCopiedSwWebhook(true);
                    window.setTimeout(() => setCopiedSwWebhook(false), 2000);
                  } catch {
                    // ignore
                  }
                }}
                className="rt-btn-ghost !h-8 !px-2.5 text-[11px] inline-flex items-center gap-1"
              >
                {copiedSwWebhook ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                {copiedSwWebhook ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>

          {/* Shared Multi-Workspace Webhook URL & Calling Checklist */}
          <div className="rounded-xl border border-[var(--rt-border)] bg-[var(--rt-surface-2)]/50 p-3 space-y-2">
            <div className="text-[11px] font-semibold text-[var(--rt-text-1)]">
              Meta Cloud API Webhook URL (auto-routes each workspace by Phone Number ID)
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 text-[11px] bg-[var(--rt-bg-0)] px-2.5 py-1.5 rounded-lg border border-[var(--rt-border)] truncate">
                {status?.webhookUrl || `${window.location.origin}/api/webhooks/whatsapp`}
              </code>
              <button
                type="button"
                onClick={() => void copyWebhook()}
                className="rt-btn-ghost !h-8 !px-2.5 text-[11px] inline-flex items-center gap-1"
              >
                {copiedWebhook ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedWebhook ? 'Copied' : 'Copy'}
              </button>
            </div>
            <p className="text-[10.5px] text-[var(--rt-text-3)] leading-relaxed">
              Subscribe to <code className="text-[var(--rt-text-2)]">messages</code> for Text + Native Voice Notes, and add{' '}
              <code className="text-[var(--rt-text-2)]">calls</code> when you enable Inbound WhatsApp Voice Calls. Tip: you can also verify any number bought in Relaytone&apos;s Numbers tab via SMS or voice OTP!
            </p>
          </div>

          <div className="flex justify-end pt-1">
            <button
              type="button"
              onClick={() => setShowSetupModal(false)}
              className="rt-btn-ghost text-xs"
            >
              Close
            </button>
          </div>
        </div>
      </ResponsiveModal>
    </div>
  );
};
