export interface WhatsAppVoiceNoteMeta {
  kind: 'voice_note' | 'translated_text';
  clipId?: string;
  voiceLabel?: string;
  voiceSource?: 'cloned' | 'agent' | 'customer';
  originalText: string;
  translatedText?: string;
  detectedLanguage?: string;
  targetLanguage?: string;
  durationSec?: number;
}

export interface ParsedWhatsAppMessage {
  isVoiceNote: boolean;
  isTranslatedText: boolean;
  displayText: string;
  meta: WhatsAppVoiceNoteMeta | null;
}

const META_PREFIX = '[[WA_VN:';
const META_SUFFIX = ']]';

export interface WhatsAppLanguageOption {
  code: string;
  label: string;
  nativeHint: string;
}

export const WHATSAPP_TARGET_LANGUAGES: WhatsAppLanguageOption[] = [
  { code: 'auto', label: 'Match Customer (Auto)', nativeHint: 'Reply in their language' },
  { code: 'original', label: 'Keep As Written', nativeHint: 'No translation' },
  { code: 'English', label: 'English', nativeHint: 'English' },
  { code: 'French', label: 'French', nativeHint: 'Français' },
  { code: 'Spanish', label: 'Spanish', nativeHint: 'Español' },
  { code: 'Arabic', label: 'Arabic', nativeHint: 'العربية' },
  { code: 'Yoruba', label: 'Yoruba', nativeHint: 'Èdè Yorùbá' },
  { code: 'Nigerian Pidgin', label: 'Nigerian Pidgin', nativeHint: 'Naija Pidgin' },
  { code: 'Hausa', label: 'Hausa', nativeHint: 'Harshen Hausa' },
  { code: 'Igbo', label: 'Igbo', nativeHint: 'Asụsụ Igbo' },
  { code: 'Swahili', label: 'Swahili', nativeHint: 'Kiswahili' },
  { code: 'Portuguese', label: 'Portuguese', nativeHint: 'Português' },
  { code: 'German', label: 'German', nativeHint: 'Deutsch' },
  { code: 'Hindi', label: 'Hindi', nativeHint: 'हिन्दी' },
  { code: 'Chinese (Mandarin)', label: 'Chinese', nativeHint: '中文' },
];

export function encodeWhatsAppRichBody(meta: WhatsAppVoiceNoteMeta): string {
  const safeMeta: WhatsAppVoiceNoteMeta = {
    kind: meta.kind,
    ...(meta.clipId ? { clipId: String(meta.clipId).slice(0, 80) } : {}),
    ...(meta.voiceLabel ? { voiceLabel: String(meta.voiceLabel).slice(0, 80) } : {}),
    ...(meta.voiceSource ? { voiceSource: meta.voiceSource } : {}),
    originalText: String(meta.originalText || '').trim().slice(0, 650),
    ...(meta.translatedText ? { translatedText: String(meta.translatedText).trim().slice(0, 650) } : {}),
    ...(meta.detectedLanguage ? { detectedLanguage: String(meta.detectedLanguage).trim().slice(0, 40) } : {}),
    ...(meta.targetLanguage ? { targetLanguage: String(meta.targetLanguage).trim().slice(0, 40) } : {}),
    ...(typeof meta.durationSec === 'number' && Number.isFinite(meta.durationSec)
      ? { durationSec: Math.max(1, Math.min(300, Math.round(meta.durationSec))) }
      : {}),
  };
  const json = JSON.stringify(safeMeta);
  const spokenSummary = safeMeta.translatedText || safeMeta.originalText;
  const fallbackLabel =
    safeMeta.kind === 'voice_note'
      ? `Voice note (${safeMeta.targetLanguage || safeMeta.detectedLanguage || 'Audio'}): ${spokenSummary}`
      : spokenSummary;
  const combined = `${META_PREFIX}${json}${META_SUFFIX}\n${fallbackLabel}`;
  return combined.slice(0, 1950);
}

export function parseWhatsAppRichBody(rawBody: string | undefined | null): ParsedWhatsAppMessage {
  const text = String(rawBody || '');
  if (text.startsWith(META_PREFIX)) {
    const endIdx = text.indexOf(META_SUFFIX);
    if (endIdx > META_PREFIX.length) {
      const jsonStr = text.slice(META_PREFIX.length, endIdx);
      try {
        const parsed = JSON.parse(jsonStr) as Partial<WhatsAppVoiceNoteMeta>;
        if (parsed && (parsed.kind === 'voice_note' || parsed.kind === 'translated_text')) {
          const meta: WhatsAppVoiceNoteMeta = {
            kind: parsed.kind,
            clipId: typeof parsed.clipId === 'string' ? parsed.clipId : undefined,
            voiceLabel: typeof parsed.voiceLabel === 'string' ? parsed.voiceLabel : undefined,
            voiceSource:
              parsed.voiceSource === 'cloned' ||
              parsed.voiceSource === 'agent' ||
              parsed.voiceSource === 'customer'
                ? parsed.voiceSource
                : undefined,
            originalText: typeof parsed.originalText === 'string' ? parsed.originalText : '',
            translatedText: typeof parsed.translatedText === 'string' ? parsed.translatedText : undefined,
            detectedLanguage:
              typeof parsed.detectedLanguage === 'string' ? parsed.detectedLanguage : undefined,
            targetLanguage: typeof parsed.targetLanguage === 'string' ? parsed.targetLanguage : undefined,
            durationSec: typeof parsed.durationSec === 'number' ? parsed.durationSec : undefined,
          };
          const primaryText = meta.translatedText || meta.originalText || text.slice(endIdx + META_SUFFIX.length).trim();
          return {
            isVoiceNote: meta.kind === 'voice_note',
            isTranslatedText: meta.kind === 'translated_text',
            displayText: primaryText,
            meta,
          };
        }
      } catch {
        // Fallback to plain text if metadata is malformed
      }
    }
  }
  return {
    isVoiceNote: false,
    isTranslatedText: false,
    displayText: text,
    meta: null,
  };
}

export function getWhatsAppPreviewText(rawBody: string | undefined | null): string {
  const parsed = parseWhatsAppRichBody(rawBody);
  if (parsed.isVoiceNote) {
    const langTag = parsed.meta?.targetLanguage || parsed.meta?.detectedLanguage;
    const prefix = langTag ? `Voice note (${langTag})` : 'Voice note';
    return parsed.displayText ? `${prefix}: ${parsed.displayText}` : prefix;
  }
  return parsed.displayText;
}

export function buildWhatsAppCallMemorySummary(params: {
  contactName: string;
  detectedLanguage?: string;
  messages: Array<{ direction: 'inbound' | 'outbound'; body: string }>;
}): string {
  const recent = params.messages.slice(-6);
  const lines = recent
    .map((m) => {
      const parsed = parseWhatsAppRichBody(m.body);
      const speaker = m.direction === 'inbound' ? params.contactName || 'Customer' : 'Us';
      const tag = parsed.isVoiceNote ? ' [Voice Note]' : '';
      const text = (parsed.meta?.originalText || parsed.displayText || '').replace(/\s+/g, ' ').trim();
      return text ? `${speaker}${tag}: ${text.slice(0, 140)}` : '';
    })
    .filter(Boolean);
  const langLine =
    params.detectedLanguage && params.detectedLanguage.toLowerCase() !== 'english'
      ? `Customer prefers ${params.detectedLanguage}. `
      : '';
  if (lines.length === 0) {
    return `${langLine}Follow up on recent WhatsApp conversation with ${params.contactName || 'this contact'}.`;
  }
  return `Continue WhatsApp chat with ${params.contactName || 'customer'}. ${langLine}Recent context: ${lines.join(' | ')}`.slice(
    0,
    520,
  );
}
