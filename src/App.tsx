import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getBrowserNotificationPermission,
  isBrowserNotificationEnabled,
  isBrowserNotificationPromptDismissed,
  requestBrowserNotificationPermission,
  setBrowserNotificationEnabled,
  setBrowserNotificationPromptDismissed,
  showBrowserNotification,
  type BrowserNotificationPermissionState,
} from './utils/browserNotifications';
import { formatCallServerLabel } from './utils/serverLabels';
import {
  getSupabaseAccessToken,
  isSupabaseConfigured,
  mapSupabaseSessionUser,
  signInWithEmail,
  signInWithGoogle,
  signOutSupabase,
  signUpWithEmail,
  supabase,
  type AuthUser,
} from './supabase';
import {
  isTurnstileConfigured,
  TurnstileWidget,
} from './components/TurnstileWidget';
import { RelaytoneBrandMark } from './components/LandingIcons';
import omnichannelGrainBg from './assets/images/omnichannel_grain_bg_1797920093177.jpg';
import {
  DashAccountIcon,
  DashAgentsIcon,
  DashAlertIcon,
  DashAnalyticsIcon,
  DashBellIcon,
  DashBellOffIcon,
  DashBellRingIcon,
  DashBrandIcon,
  DashBusinessIcon,
  DashCloseIcon,
  DashContactsIcon,
  DashDialerIcon,
  DashGlobeIcon,
  DashHangupIcon,
  DashHomeIcon,
  DashIncomingIcon,
  DashMenuIcon,
  DashMessagesIcon,
  DashNumbersIcon,
  DashRatesIcon,
  DashSearchIcon,
  DashSignOutIcon,
  DashSparkleIcon,
  DashTeamIcon,
  DashVoiceIcon,
  DashWalletIcon,
  DashWhatsAppIcon,
} from './components/DashboardIcons';
import type {
  ActiveTab,
  AgentSafetySettings,
  BaseVoiceName,
  BillingRateCard,
  BrandAccentColor,
  BusinessVerificationRecord,
  CallLog,
  CallStatusEvent,
  CarrierBalanceSnapshot,
  ClonedVoice,
  Contact,
  IncomingCallEvent,
  OutboundCampaignDraft,
  OwnedPhoneNumber,
  ProviderStatus,
  PublicPortalBranding,
  SelectableTelephonyCarrier,
  SmsMessage,
  StaffInvite,
  SupportTicket,
  UsageLedgerEntry,
  UserNotification,
  UserWallet,
  VoiceAgentConfig,
  VoiceScript,
  WalletAlertEvent,
  WorkspaceConfig,
  WorkspaceMember,
} from './types';
import { HomeDashboardPanel } from './components/HomeDashboardPanel';
import { AgentsPanel } from './components/AgentsPanel';
import { AccountSettingsPanel } from './components/AccountSettingsPanel';
import { BusinessSupportPanel } from './components/BusinessSupportPanel';
import { DialerPanel } from './components/DialerPanel';
import { SmsInboxPanel } from './components/SmsInboxPanel';
import { VoiceStudioPanel } from './components/VoiceStudioPanel';
import { NumbersBalancePanel } from './components/NumbersBalancePanel';
import { ContactsPanel } from './components/ContactsPanel';
import { StaffPanel } from './components/StaffPanel';
import { StackCostPanel } from './components/StackCostPanel';
import { BrandingSettingsPanel } from './components/BrandingSettingsPanel';
import { WhatsAppPanel } from './components/WhatsAppPanel';
import { AnalyticsPanel } from './components/AnalyticsPanel';
import { LandingHomePage } from './components/LandingHomePage';
import { readJsonResponse } from './utils/http';
import { playHangupTone, startInboundRingtone, unlockAudio } from './utils/ringtone';
import {
  DEFAULT_SAFETY_SETTINGS,
  DEFAULT_VERIFICATION,
  createDefaultAgents,
  hydrateAgentDefaults,
  loadAgentSafety,
  loadBusinessVerification,
  loadCampaigns,
  loadSupportTickets,
  loadWorkspaceAgents,
  saveAgentSafety,
  saveBusinessVerification,
  saveCampaigns,
  saveSupportTickets,
  saveWorkspaceAgents,
} from './utils/workspaceExtras';
import {
  BRAND_THEME_LIST,
  applyDocumentBranding,
  getBrandInitials,
  getBrandTheme,
  isValidRasterLogoDataUrl,
  normalizeClientSubdomain,
} from './utils/brandTheme';

function normalizePhoneDigits(phone?: string): string {
  const digits = (phone || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return digits.slice(1);
  }
  return digits;
}

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [accessState, setAccessState] = useState<
    'checking' | 'granted' | 'onboarding' | 'migrations_needed' | 'denied'
  >('checking');
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>('');
  const [currentMember, setCurrentMember] = useState<WorkspaceMember | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState('');
  const [authNotice, setAuthNotice] = useState('');
  const [authMode, setAuthMode] = useState<'signin' | 'signup'>(() => {
    if (typeof window === 'undefined') return 'signin';
    const params = new URLSearchParams(window.location.search);
    if (params.has('signup') || window.location.pathname === '/signup') {
      return 'signup';
    }
    return 'signin';
  });
  const [showAuthPortal, setShowAuthPortal] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    const path = window.location.pathname.toLowerCase();
    return (
      params.has('auth') ||
      params.has('signin') ||
      params.has('signup') ||
      params.has('invite') ||
      path === '/login' ||
      path === '/signin' ||
      path === '/signup' ||
      path === '/app'
    );
  });
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authName, setAuthName] = useState('');
  const [captchaToken, setCaptchaToken] = useState('');
  const [captchaResetKey, setCaptchaResetKey] = useState(0);
  const [onboardingError, setOnboardingError] = useState('');
  const [onboardingWorkspaceName, setOnboardingWorkspaceName] = useState('');
  const [onboardingSubdomain, setOnboardingSubdomain] = useState('');
  const [onboardingAccentColor, setOnboardingAccentColor] = useState<BrandAccentColor>('teal');
  const [onboardingInviteToken, setOnboardingInviteToken] = useState('');
  const [submittingOnboarding, setSubmittingOnboarding] = useState(false);
  const [migrationMissing, setMigrationMissing] = useState<string[]>([]);
  const [migrationMessage, setMigrationMessage] = useState('');
  const [sessionRefreshKey, setSessionRefreshKey] = useState(0);
  const [portalBranding, setPortalBranding] = useState<PublicPortalBranding | null>(null);
  const [tenantSubdomainLock, setTenantSubdomainLock] = useState('');
  const [hasInviteLinkParam, setHasInviteLinkParam] = useState(false);
  const [portalRedirectNotice, setPortalRedirectNotice] = useState<{
    tone: 'error' | 'success';
    message: string;
    portalUrl?: string;
    assignedSlug?: string;
  } | null>(null);

  const [activeTab, setActiveTab] = useState<ActiveTab>('home');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const taskInputRef = useRef<HTMLInputElement | null>(null);

  const [agents, setAgents] = useState<VoiceAgentConfig[]>([]);
  const [agentSafety, setAgentSafety] = useState<AgentSafetySettings>(DEFAULT_SAFETY_SETTINGS);
  const [campaigns, setCampaigns] = useState<OutboundCampaignDraft[]>([]);
  const [businessVerification, setBusinessVerification] =
    useState<BusinessVerificationRecord>(DEFAULT_VERIFICATION);
  const [supportTickets, setSupportTickets] = useState<SupportTicket[]>([]);

  const [workspace, setWorkspace] = useState<WorkspaceConfig | null>(null);
  const [providerStatus, setProviderStatus] = useState<ProviderStatus | null>(null);
  const [carrierBalances, setCarrierBalances] = useState<CarrierBalanceSnapshot | null>(null);
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [invites, setInvites] = useState<StaffInvite[]>([]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [smsMessages, setSmsMessages] = useState<SmsMessage[]>([]);
  const [callLogs, setCallLogs] = useState<CallLog[]>([]);
  const [scripts, setScripts] = useState<VoiceScript[]>([]);
  const [clonedVoices, setClonedVoices] = useState<ClonedVoice[]>([]);
  const [ownedNumbers, setOwnedNumbers] = useState<OwnedPhoneNumber[]>([]);
  const [wallet, setWallet] = useState<UserWallet | null>(null);
  const [usageLedger, setUsageLedger] = useState<UsageLedgerEntry[]>([]);
  const [notifications, setNotifications] = useState<UserNotification[]>([]);
  const [rateCard, setRateCard] = useState<BillingRateCard | null>(null);
  const [allWallets, setAllWallets] = useState<UserWallet[]>([]);
  const [allWorkspaceNumbers, setAllWorkspaceNumbers] = useState<OwnedPhoneNumber[]>([]);
  const [liveWalletAlert, setLiveWalletAlert] = useState<WalletAlertEvent | null>(null);
  const [quickTopupSubmitting, setQuickTopupSubmitting] = useState(false);
  const [quickTopupMessage, setQuickTopupMessage] = useState('');

  const [prefillCall, setPrefillCall] = useState<{ phone: string; name: string; context?: string }>({
    phone: '',
    name: '',
    context: '',
  });
  const [prefillAgentId, setPrefillAgentId] = useState('');
  const [prefillSms, setPrefillSms] = useState({ phone: '', name: '' });
  const [seedingSamples, setSeedingSamples] = useState(false);
  const [switchingTelephony, setSwitchingTelephony] = useState(false);
  const [settingUpTelnyx, setSettingUpTelnyx] = useState(false);

  const [incomingCall, setIncomingCall] = useState<IncomingCallEvent | null>(null);
  const [incomingError, setIncomingError] = useState('');
  const [answeringIncoming, setAnsweringIncoming] = useState(false);
  const [lastCallStatus, setLastCallStatus] = useState<(CallStatusEvent & { seq: number }) | null>(null);
  const [acceptedIncomingCall, setAcceptedIncomingCall] = useState<{
    logId: string;
    providerCallId: string;
    mode: 'pstn' | 'local-preview';
    phone: string;
    name: string;
    startedAt: number;
    seq: number;
  } | null>(null);

  const processedWebhookIds = useRef<Set<string>>(new Set());
  const contactsRef = useRef<Contact[]>([]);
  const workspaceRef = useRef<WorkspaceConfig | null>(null);
  const ownedNumbersRef = useRef<OwnedPhoneNumber[]>([]);
  const incomingCallRef = useRef<IncomingCallEvent | null>(null);
  const answeringCallIdRef = useRef<string | null>(null);
  const inboundRingStopRef = useRef<(() => void) | null>(null);
  const inboundRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncedInitialTelephonyRef = useRef(false);
  const activeTabRef = useRef<ActiveTab>(activeTab);
  const incomingCallNotifRef = useRef<Notification | null>(null);
  const lastWalletNotifKeyRef = useRef<string>('');
  const pendingUserSettingsPatchRef = useRef<{
    agents?: VoiceAgentConfig[];
    agentSafety?: AgentSafetySettings;
    campaigns?: OutboundCampaignDraft[];
    businessVerification?: BusinessVerificationRecord;
    supportTickets?: SupportTicket[];
  }>({});
  const userSettingsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLocalSettingsEditAtRef = useRef<number>(0);

  const [notifPermission, setNotifPermission] = useState<BrowserNotificationPermissionState>(() =>
    getBrowserNotificationPermission(),
  );
  const [notifEnabled, setNotifEnabled] = useState<boolean>(() => isBrowserNotificationEnabled());
  const [showNotifPrompt, setShowNotifPrompt] = useState<boolean>(
    () =>
      getBrowserNotificationPermission() === 'default' && !isBrowserNotificationPromptDismissed(),
  );
  const [notifFeedback, setNotifFeedback] = useState<string>('');
  const [requestingNotif, setRequestingNotif] = useState<boolean>(false);

  const clearInboundRetry = useCallback(() => {
    if (inboundRetryTimerRef.current) {
      clearTimeout(inboundRetryTimerRef.current);
      inboundRetryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    contactsRef.current = contacts;
  }, [contacts]);

  useEffect(() => {
    workspaceRef.current = workspace;
  }, [workspace]);

  useEffect(() => {
    ownedNumbersRef.current = ownedNumbers;
  }, [ownedNumbers]);

  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  useEffect(() => {
    if (!activeWorkspaceId || !user?.uid) return;
    setAgents(
      loadWorkspaceAgents(
        activeWorkspaceId,
        user.uid,
        workspaceRef.current?.voiceName || 'My Voice',
        workspaceRef.current?.phoneNumber || '',
      ),
    );
    setAgentSafety(loadAgentSafety(activeWorkspaceId, user.uid));
    setCampaigns(loadCampaigns(activeWorkspaceId, user.uid));
    setBusinessVerification(loadBusinessVerification(activeWorkspaceId, user.uid));
    setSupportTickets(loadSupportTickets(activeWorkspaceId, user.uid));
  }, [activeWorkspaceId, user?.uid]);

  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setActiveTab('home');
        setMobileNavOpen(false);
        setAlertsOpen(false);
        setTimeout(() => taskInputRef.current?.focus(), 60);
      } else if (e.key === 'Escape') {
        setMobileNavOpen(false);
        setAlertsOpen(false);
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, []);

  useEffect(() => {
    incomingCallRef.current = incomingCall;
    if (!incomingCall) {
      clearInboundRetry();
      if (incomingCallNotifRef.current) {
        try {
          incomingCallNotifRef.current.close();
        } catch {
          // ignore
        }
        incomingCallNotifRef.current = null;
      }
    }
  }, [incomingCall, clearInboundRetry]);

  useEffect(() => {
    if (!notifFeedback) return;
    const timer = setTimeout(() => setNotifFeedback(''), 5500);
    return () => clearTimeout(timer);
  }, [notifFeedback]);

  useEffect(() => {
    const syncPermission = () => {
      const next = getBrowserNotificationPermission();
      setNotifPermission((prev) => (prev === next ? prev : next));
      if (next !== 'default') {
        setShowNotifPrompt(false);
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') syncPermission();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    let cancelled = false;
    let permStatus: PermissionStatus | null = null;
    if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
      void navigator.permissions
        .query({ name: 'notifications' as PermissionName })
        .then((status) => {
          if (cancelled) return;
          permStatus = status;
          status.onchange = syncPermission;
        })
        .catch(() => {
          // ignore unsupported Permissions API queries
        });
    }
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      if (permStatus) permStatus.onchange = null;
    };
  }, []);

  const handleEnableBrowserNotifications = useCallback(async () => {
    if (requestingNotif) return;
    setRequestingNotif(true);
    setNotifFeedback('');
    try {
      const result = await requestBrowserNotificationPermission();
      setNotifPermission(result);
      if (result === 'granted') {
        setNotifEnabled(true);
        setShowNotifPrompt(false);
        setBrowserNotificationPromptDismissed(false);
        showBrowserNotification({
          title: 'Notifications enabled',
          body: `You'll receive alerts for incoming calls and SMS messages in ${workspaceRef.current?.brandName || 'RelayTone'}.`,
          tag: 'relaytone-notif-enabled',
        });
        setNotifFeedback('Browser notifications are now turned on.');
      } else if (result === 'denied') {
        setShowNotifPrompt(false);
        setNotifFeedback(
          'Notifications are blocked by your browser. Click the site settings icon in the address bar to allow them.',
        );
      } else if (result === 'unsupported') {
        setShowNotifPrompt(false);
        setNotifFeedback('Browser notifications are not supported in this window.');
      } else {
        setNotifFeedback('Notification permission was not granted yet.');
      }
    } finally {
      setRequestingNotif(false);
    }
  }, [requestingNotif]);

  const handleDismissNotifPrompt = useCallback(() => {
    setShowNotifPrompt(false);
    setBrowserNotificationPromptDismissed(true);
  }, []);

  const handleHeaderBellClick = useCallback(() => {
    const current = getBrowserNotificationPermission();
    setNotifPermission(current);
    if (current === 'unsupported') {
      setNotifFeedback('Browser notifications are not supported in this window.');
      return;
    }
    if (current === 'denied') {
      setNotifFeedback(
        'Notifications are blocked in your browser settings. Allow notifications for this site to receive alerts.',
      );
      return;
    }
    if (current === 'default') {
      setBrowserNotificationPromptDismissed(false);
      setShowNotifPrompt(true);
      return;
    }
    const next = !notifEnabled;
    setNotifEnabled(next);
    setBrowserNotificationEnabled(next);
    setNotifFeedback(
      next ? 'Browser notifications turned on.' : 'Browser notifications muted.',
    );
  }, [notifEnabled]);

  const stopInboundRing = useCallback(() => {
    if (inboundRingStopRef.current) {
      inboundRingStopRef.current();
      inboundRingStopRef.current = null;
    }
  }, []);

  useEffect(() => {
    const handleUnlock = () => unlockAudio();
    window.addEventListener('pointerdown', handleUnlock, { passive: true });
    window.addEventListener('keydown', handleUnlock, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', handleUnlock);
      window.removeEventListener('keydown', handleUnlock);
      stopInboundRing();
      clearInboundRetry();
    };
  }, [stopInboundRing, clearInboundRetry]);

  const isOwner = useMemo(() => {
    return Boolean(
      currentMember?.role === 'owner' ||
        currentMember?.role === 'admin' ||
        (workspace?.ownerId && user?.uid && workspace.ownerId === user.uid),
    );
  }, [currentMember, workspace, user]);

  const getToken = useCallback(async () => {
    return getSupabaseAccessToken();
  }, []);

  // Resolve public white-label portal branding from subdomain (or ?portal=<slug>) before login
  useEffect(() => {
    let cancelled = false;
    const loadPortalBranding = async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const queryInvite = params.get('invite')?.trim() || '';
        if (queryInvite && !cancelled) {
          setHasInviteLinkParam(true);
          setOnboardingInviteToken((prev) => prev || queryInvite);
        }
        const queryPortal = params.get('portal')?.trim() || '';
        const url = queryPortal
          ? `/api/portal/branding?portal=${encodeURIComponent(queryPortal)}`
          : '/api/portal/branding';
        const resp = await fetch(url);
        if (!resp.ok) return;
        const data = await readJsonResponse<PublicPortalBranding>(resp);
        if (!cancelled) {
          setPortalBranding(data);
        }
      } catch {
        // Non-fatal fallback to default branding
      }
    };
    void loadPortalBranding();
    return () => {
      cancelled = true;
    };
  }, []);

  // Sync browser tab title & favicon with active personal brand or subdomain login brand
  useEffect(() => {
    if (workspace) {
      applyDocumentBranding(
        workspace.brandName || workspace.name,
        workspace.brandLogoUrl,
        workspace.brandAccentColor,
      );
    } else if (portalBranding?.matched) {
      applyDocumentBranding(
        portalBranding.brandName,
        portalBranding.logoUrl,
        portalBranding.accentColor,
      );
    } else {
      applyDocumentBranding('', '', 'teal');
    }
  }, [workspace, portalBranding]);

  useEffect(() => {
    if (!supabase) {
      setUser(null);
      setAuthReady(true);
      return;
    }

    let mounted = true;
    void supabase.auth.getSession().then(({ data }) => {
      if (!mounted) return;
      setUser(mapSupabaseSessionUser(data.session));
      setAuthReady(true);
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!mounted) return;
      setUser(mapSupabaseSessionUser(session));
      setAuthReady(true);
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!authReady) return;
    if (!user) {
      setAccessState('denied');
      setActiveWorkspaceId('');
      setCurrentMember(null);
      setWorkspace(null);
      setMembers([]);
      setInvites([]);
      setContacts([]);
      setSmsMessages([]);
      setCallLogs([]);
      setScripts([]);
      setClonedVoices([]);
      setOwnedNumbers([]);
      setWallet(null);
      setUsageLedger([]);
      setNotifications([]);
      setRateCard(null);
      setAllWallets([]);
      setAllWorkspaceNumbers([]);
      setLiveWalletAlert(null);
      setCarrierBalances(null);
      setAgents([]);
      setAgentSafety(DEFAULT_SAFETY_SETTINGS);
      setCampaigns([]);
      setBusinessVerification(DEFAULT_VERIFICATION);
      setSupportTickets([]);
      if (userSettingsSaveTimerRef.current) {
        clearTimeout(userSettingsSaveTimerRef.current);
        userSettingsSaveTimerRef.current = null;
      }
      pendingUserSettingsPatchRef.current = {};
      syncedInitialTelephonyRef.current = false;
      return;
    }

    let cancelled = false;

    const bootstrapAccess = async () => {
      setAccessState('checking');
      setOnboardingError('');
      try {
        const token = await getToken();
        const resp = await fetch('/api/auth/session', {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await readJsonResponse<{
          error?: string;
          code?: string;
          assignedSlug?: string;
          portalUrl?: string;
          tenantSubdomainLock?: string;
          needsMigrations?: boolean;
          needsOnboarding?: boolean;
          migrations?: { missingItems?: string[]; message?: string };
          membership?: {
            id?: string;
            user_id?: string;
            workspace_id?: string;
            role?: WorkspaceMember['role'];
            active?: boolean;
            status?: string;
            display_name?: string;
            email?: string;
          } | null;
          workspace?: {
            id?: string;
            name?: string;
            owner_id?: string;
            owner_name?: string;
            approved?: boolean;
            approval_status?: 'pending' | 'approved' | 'suspended';
            phone_number?: string;
            telephony_provider?: WorkspaceConfig['telephonyProvider'];
            voice_provider?: WorkspaceConfig['voiceProvider'];
            voice_id?: string;
            voice_name?: string;
            voice_style_prompt?: string;
            voice_transcript?: string;
            base_voice_name?: BaseVoiceName;
            active_voice_doc_id?: string | null;
            monthly_budget_cents?: number;
            balance_cents?: number;
            subdomain_slug?: string | null;
            brand_name?: string | null;
            brand_tagline?: string | null;
            brand_logo_url?: string | null;
            brand_accent_color?: BrandAccentColor | null;
            personal_greeting?: string | null;
            portal_base_domain?: string | null;
            portal_url?: string | null;
          } | null;
        }>(resp);

        if (cancelled) return;

        if (resp.status === 503 && data.needsMigrations) {
          setMigrationMissing(data.migrations?.missingItems || []);
          setMigrationMessage(
            data.error ||
              data.migrations?.message ||
              'Supabase migrations have not been applied yet.',
          );
          setAccessState('migrations_needed');
          return;
        }

        if (resp.status === 403 && data.code === 'PORTAL_SUBDOMAIN_MISMATCH') {
          const safeUrl =
            data.portalUrl &&
            (/^https:\/\/[a-z0-9.-]+$/i.test(data.portalUrl) ||
              /^http:\/\/[a-z0-9.-]+\.localhost(?::\d{1,5})?$/i.test(data.portalUrl))
              ? data.portalUrl
              : undefined;
          setPortalRedirectNotice({
            tone: 'error',
            message:
              data.error ||
              'This account is locked to a different private subdomain and cannot be used here.',
            portalUrl: safeUrl,
            assignedSlug: data.assignedSlug,
          });
          setAccessState('denied');
          await signOutSupabase();
          return;
        }

        if (!resp.ok) {
          setOnboardingError(data.error || 'Could not verify workspace session.');
          setAccessState('denied');
          return;
        }

        setTenantSubdomainLock(data.tenantSubdomainLock || '');

        if (data.needsOnboarding || !data.membership?.workspace_id) {
          const firstName = user.displayName.split(' ')[0] || 'My';
          const defaultStudioName = `${firstName}'s Studio`;
          setOnboardingWorkspaceName((prev) => prev || defaultStudioName);
          setOnboardingSubdomain((prev) => prev || normalizeClientSubdomain(firstName));
          setAccessState('onboarding');
          return;
        }

        const isActive =
          data.membership.active !== false &&
          data.membership.status !== 'suspended' &&
          data.membership.status !== 'revoked';
        if (!isActive) {
          setAccessState('denied');
          return;
        }

        const wsId = data.membership.workspace_id;
        setCurrentMember({
          id: data.membership.id || user.uid,
          uid: data.membership.user_id || user.uid,
          workspaceId: wsId,
          email: data.membership.email || user.email,
          displayName: data.membership.display_name || user.displayName,
          role: data.membership.role || 'owner',
          active: true,
        });
        setActiveWorkspaceId(wsId);

        if (data.workspace) {
          const wsName = data.workspace.name || 'My Studio';
          setWorkspace({
            id: data.workspace.id || wsId,
            name: wsName,
            ownerId: data.workspace.owner_id || user.uid,
            ownerName: data.workspace.owner_name || user.displayName,
            approved: Boolean(data.workspace.approved),
            approvalStatus:
              data.workspace.approval_status ||
              (data.workspace.approved ? 'approved' : 'pending'),
            phoneNumber: data.workspace.phone_number || '',
            telephonyProvider: data.workspace.telephony_provider || 'signalwire',
            voiceProvider: data.workspace.voice_provider || 'self-hosted',
            voiceId: data.workspace.voice_id || '',
            voiceName: data.workspace.voice_name || 'My Voice',
            voiceStylePrompt:
              data.workspace.voice_style_prompt || 'Warm, grounded, conversational tone',
            voiceTranscript: data.workspace.voice_transcript || '',
            baseVoiceName: data.workspace.base_voice_name || 'Charon',
            activeVoiceDocId: data.workspace.active_voice_doc_id || undefined,
            monthlyBudgetCents: data.workspace.monthly_budget_cents ?? 5000,
            balanceCents: data.workspace.balance_cents ?? 0,
            subdomainSlug: data.workspace.subdomain_slug || '',
            brandName: data.workspace.brand_name || wsName,
            brandTagline: data.workspace.brand_tagline || '',
            brandLogoUrl: data.workspace.brand_logo_url || '',
            brandAccentColor: data.workspace.brand_accent_color || 'teal',
            personalGreeting: data.workspace.personal_greeting || '',
            portalBaseDomain: data.workspace.portal_base_domain || '',
            portalUrl: data.workspace.portal_url || '',
          });
        }

        setPortalRedirectNotice(null);
        setAccessState('granted');
      } catch (err) {
        console.error('Access check error:', err);
        if (!cancelled) {
          setOnboardingError(err instanceof Error ? err.message : 'Access check failed.');
          setAccessState('denied');
        }
      }
    };

    void bootstrapAccess();
    return () => {
      cancelled = true;
    };
  }, [authReady, user, getToken, sessionRefreshKey]);

  const fetchWorkspaceData = useCallback(async () => {
    if (!user || !activeWorkspaceId) return;
    try {
      const token = await getToken();
      const resp = await fetch('/api/workspace/data', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) return;
      const data = await readJsonResponse<{
        workspace?: WorkspaceConfig;
        currentMember?: WorkspaceMember;
        members?: WorkspaceMember[];
        contacts?: Contact[];
        scripts?: VoiceScript[];
        clonedVoices?: ClonedVoice[];
        ownedNumbers?: OwnedPhoneNumber[];
        smsMessages?: SmsMessage[];
        callLogs?: CallLog[];
        invites?: StaffInvite[];
        wallet?: UserWallet | null;
        usageLedger?: UsageLedgerEntry[];
        notifications?: UserNotification[];
        rateCard?: BillingRateCard | null;
        allWallets?: UserWallet[];
        allWorkspaceNumbers?: OwnedPhoneNumber[];
        userAgentSettings?: {
          exists?: boolean;
          migrationPending?: boolean;
          agents?: VoiceAgentConfig[];
          agentSafety?: AgentSafetySettings | null;
          campaigns?: OutboundCampaignDraft[];
          businessVerification?: BusinessVerificationRecord | null;
          supportTickets?: SupportTicket[];
        } | null;
      }>(resp);

      if (data.workspace) setWorkspace(data.workspace);
      if (data.currentMember) setCurrentMember(data.currentMember);
      if (data.members) setMembers(data.members);
      if (data.contacts) setContacts(data.contacts);
      if (data.scripts) setScripts(data.scripts);
      if (data.clonedVoices) setClonedVoices(data.clonedVoices);
      if (data.ownedNumbers) setOwnedNumbers(data.ownedNumbers);
      if (data.smsMessages) setSmsMessages(data.smsMessages);
      if (data.callLogs) setCallLogs(data.callLogs);
      if (data.invites) setInvites(data.invites);
      if (data.wallet !== undefined) {
        setWallet(data.wallet);
        if (data.wallet && data.wallet.balanceCents > data.wallet.lowBalanceThresholdCents) {
          setLiveWalletAlert(null);
        }
      }
      if (data.usageLedger) setUsageLedger(data.usageLedger);
      if (data.notifications) setNotifications(data.notifications);
      if (data.rateCard !== undefined) setRateCard(data.rateCard);
      if (data.allWallets) setAllWallets(data.allWallets);
      if (data.allWorkspaceNumbers) setAllWorkspaceNumbers(data.allWorkspaceNumbers);

      const serverSettings = data.userAgentSettings;
      const recentlyEditedLocally =
        Date.now() - lastLocalSettingsEditAtRef.current < 1500 ||
        Object.keys(pendingUserSettingsPatchRef.current).length > 0;
      if (serverSettings && !serverSettings.migrationPending && !recentlyEditedLocally) {
        const wsVoiceName = data.workspace?.voiceName || workspaceRef.current?.voiceName || 'My Voice';
        const wsPhone = data.workspace?.phoneNumber || workspaceRef.current?.phoneNumber || '';
        if (serverSettings.exists) {
          if (Array.isArray(serverSettings.agents) && serverSettings.agents.length > 0) {
            const hydrated = serverSettings.agents.map((a, idx) => hydrateAgentDefaults(a, idx));
            setAgents(hydrated);
            saveWorkspaceAgents(activeWorkspaceId, user.uid, hydrated);
          } else {
            const defaults = createDefaultAgents(wsVoiceName, wsPhone);
            setAgents(defaults);
            saveWorkspaceAgents(activeWorkspaceId, user.uid, defaults);
          }
          if (serverSettings.agentSafety) {
            const mergedSafety = { ...DEFAULT_SAFETY_SETTINGS, ...serverSettings.agentSafety };
            setAgentSafety(mergedSafety);
            saveAgentSafety(activeWorkspaceId, user.uid, mergedSafety);
          }
          if (Array.isArray(serverSettings.campaigns)) {
            setCampaigns(serverSettings.campaigns);
            saveCampaigns(activeWorkspaceId, user.uid, serverSettings.campaigns);
          }
          if (serverSettings.businessVerification) {
            const mergedVerification = {
              ...DEFAULT_VERIFICATION,
              ...serverSettings.businessVerification,
            };
            setBusinessVerification(mergedVerification);
            saveBusinessVerification(activeWorkspaceId, user.uid, mergedVerification);
          }
          if (Array.isArray(serverSettings.supportTickets)) {
            setSupportTickets(serverSettings.supportTickets);
            saveSupportTickets(activeWorkspaceId, user.uid, serverSettings.supportTickets);
          }
        }
      }
    } catch {
      // Ignore transient fetch failure
    }
  }, [user, activeWorkspaceId, getToken]);

  useEffect(() => {
    if (!authReady || !user || accessState !== 'granted' || !activeWorkspaceId) return;

    let cancelled = false;
    const loadStatus = async () => {
      try {
        const token = await getToken();
        const statusResp = await fetch('/api/config/status', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (statusResp.ok && !cancelled) {
          setProviderStatus(await readJsonResponse<ProviderStatus>(statusResp));
        }
        if (isOwner) {
          const balanceResp = await fetch('/api/billing/balance', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (balanceResp.ok && !cancelled) {
            setCarrierBalances(await readJsonResponse<CarrierBalanceSnapshot>(balanceResp));
          }
        }
      } catch {
        // Ignore transient status fetch failure
      }
    };
    void loadStatus();
    void fetchWorkspaceData();

    if (!supabase) {
      return () => {
        cancelled = true;
      };
    }

    const triggerRefresh = () => {
      if (!cancelled) {
        void fetchWorkspaceData();
      }
    };

    const channel = supabase
      .channel(`ws_${activeWorkspaceId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'workspaces', filter: `id=eq.${activeWorkspaceId}` },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'workspace_members',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'contacts',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'voice_scripts',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'cloned_voices',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'phone_numbers',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'sms_messages',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'call_logs',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'staff_invites',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'user_wallets',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'usage_ledger',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'user_notifications',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'user_agent_settings',
          filter: `user_id=eq.${user.uid}`,
        },
        triggerRefresh,
      )
      .subscribe();

    return () => {
      cancelled = true;
      void supabase?.removeChannel(channel);
    };
  }, [authReady, user, accessState, activeWorkspaceId, getToken, fetchWorkspaceData]);

  useEffect(() => {
    if (
      syncedInitialTelephonyRef.current ||
      !authReady ||
      !user ||
      accessState !== 'granted' ||
      !workspace ||
      !providerStatus
    ) {
      return;
    }
    syncedInitialTelephonyRef.current = true;
    if (
      isOwner &&
      Boolean(providerStatus.signalwireConfigured) &&
      providerStatus.selectedTelephonyProvider !== 'signalwire'
    ) {
      void (async () => {
        try {
          const token = await getToken();
          const resp = await fetch('/api/config/telephony-provider', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ provider: 'signalwire' }),
          });
          if (resp.ok) {
            setProviderStatus(await readJsonResponse<ProviderStatus>(resp));
          }
        } catch {
          // ignore transient initial carrier sync error
        }
      })();
    }
  }, [authReady, user, accessState, workspace, providerStatus, isOwner]);

  useEffect(() => {
    if (!authReady || !user || accessState !== 'granted' || !activeWorkspaceId) return;
    const controller = new AbortController();
    const handledIncomingIds = new Set<string>();

    const matchesWorkspaceLine = (toPhone?: string, provider?: string): boolean => {
      const wsDigits = new Set<string>();
      for (const n of ownedNumbersRef.current) {
        if (n.status === 'active') {
          const d = normalizePhoneDigits(n.phoneNumber);
          if (d) wsDigits.add(d);
        }
      }
      const primaryPhoneDigits = normalizePhoneDigits(workspaceRef.current?.phoneNumber);
      if (primaryPhoneDigits) wsDigits.add(primaryPhoneDigits);

      if (provider === 'local-preview') {
        if (!toPhone || toPhone === 'Workspace Line' || wsDigits.size === 0) return true;
        return wsDigits.has(normalizePhoneDigits(toPhone));
      }
      if (wsDigits.size > 0) {
        const toDigits = normalizePhoneDigits(toPhone);
        return Boolean(toDigits) && wsDigits.has(toDigits);
      }
      return true;
    };

    const triggerIncomingCallPopup = (payload: IncomingCallEvent) => {
      if (!payload.providerCallId) return;
      if (!matchesWorkspaceLine(payload.toPhone, payload.provider)) return;
      if (incomingCallRef.current?.providerCallId === payload.providerCallId) return;
      if (handledIncomingIds.has(payload.providerCallId)) return;
      handledIncomingIds.add(payload.providerCallId);

      const normalizedFrom = payload.fromPhone.replace(/\D/g, '');
      const matchedContact = contactsRef.current.find(
        (c) => c.phone.replace(/\D/g, '') === normalizedFrom,
      );
      stopInboundRing();
      setIncomingError('');
      inboundRingStopRef.current = startInboundRingtone();
      const displayCaller = matchedContact?.name || payload.contactName || payload.fromPhone;
      setIncomingCall({
        ...payload,
        contactName: matchedContact?.name || payload.contactName || '',
      });
      if (incomingCallNotifRef.current) {
        try {
          incomingCallNotifRef.current.close();
        } catch {
          // ignore
        }
      }
      incomingCallNotifRef.current = showBrowserNotification({
        title: 'Incoming Call',
        body: payload.toPhone
          ? `${displayCaller} is calling ${payload.toPhone}`
          : `${displayCaller} is calling`,
        tag: `call-${payload.providerCallId}`,
        requireInteraction: true,
        onClick: () => {
          setActiveTab('dialer');
        },
      });
    };

    const listenWebhooks = async () => {
      let backoffMs = 1500;
      while (!controller.signal.aborted) {
        try {
          const token = await getToken();
          const resp = await fetch('/api/webhooks/stream', {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          });
          if (!resp.ok || !resp.body) {
            throw new Error(`Stream status ${resp.status}`);
          }
          backoffMs = 1500;
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (!controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split('\n\n');
            buffer = frames.pop() || '';
            for (const frame of frames) {
              const eventLine = frame.split('\n').find((l) => l.startsWith('event: '));
              const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
              if (!eventLine || !dataLine) continue;
              const eventType = eventLine.slice(7).trim();

              if (eventType === 'incoming_call') {
                try {
                  const payload = JSON.parse(dataLine.slice(6)) as IncomingCallEvent;
                  triggerIncomingCallPopup(payload);
                } catch {
                  // Ignore malformed incoming_call event
                }
                continue;
              }

              if (eventType === 'call_status') {
                try {
                  const payload = JSON.parse(dataLine.slice(6)) as CallStatusEvent;
                  if (!payload.providerCallId) continue;
                  setLastCallStatus({ ...payload, seq: Date.now() });
                  if (
                    incomingCallRef.current &&
                    incomingCallRef.current.providerCallId === payload.providerCallId &&
                    (payload.status === 'active' || payload.status === 'completed' || payload.status === 'failed')
                  ) {
                    const isAnsweringThisCall =
                      answeringCallIdRef.current === payload.providerCallId;
                    stopInboundRing();
                    if (payload.status === 'active' && isAnsweringThisCall) {
                      // Let attemptAnswerIncoming finish handing off to the Dialer talk screen
                      continue;
                    }
                    if (payload.status !== 'active') {
                      answeringCallIdRef.current = null;
                      clearInboundRetry();
                      setAnsweringIncoming(false);
                      playHangupTone();
                    }
                    setIncomingCall(null);
                  }
                } catch {
                  // Ignore malformed call_status event
                }
                continue;
              }

              if (eventType === 'wallet') {
                try {
                  const payload = JSON.parse(dataLine.slice(6)) as WalletAlertEvent;
                  if (typeof payload.balanceCents === 'number') {
                    setWallet((prev) =>
                      prev
                        ? {
                            ...prev,
                            balanceCents: payload.balanceCents,
                            balanceUsd: payload.balanceCents / 100,
                            lowBalanceNotified: Boolean(payload.lowBalance || prev.lowBalanceNotified),
                          }
                        : prev,
                    );
                  }
                  if (payload.lowBalance || payload.exhausted) {
                    setLiveWalletAlert(payload);
                    const alertKey = payload.exhausted
                      ? `zero-${payload.providerCallId || 'wallet'}`
                      : 'low-balance';
                    if (lastWalletNotifKeyRef.current !== alertKey) {
                      lastWalletNotifKeyRef.current = alertKey;
                      showBrowserNotification({
                        title: payload.exhausted
                          ? 'Prepaid balance reached $0.00'
                          : 'Low prepaid balance',
                        body: payload.exhausted
                          ? 'Calling, SMS, and number purchases are paused until you top up.'
                          : `Balance is $${(payload.balanceCents / 100).toFixed(2)}. Top up soon to avoid interruptions.`,
                        tag: `wallet-${alertKey}`,
                        onClick: () => setActiveTab('numbers'),
                      });
                    }
                  } else if (
                    typeof payload.balanceCents === 'number' &&
                    typeof payload.lowBalanceThresholdCents === 'number' &&
                    payload.balanceCents > payload.lowBalanceThresholdCents
                  ) {
                    lastWalletNotifKeyRef.current = '';
                  }
                  void fetchWorkspaceData();
                } catch {
                  // Ignore malformed wallet event
                }
                continue;
              }

              if (eventType !== 'sms') continue;
              try {
                const payload = JSON.parse(dataLine.slice(6)) as {
                  id: string;
                  fromPhone?: string;
                  toPhone?: string;
                  body?: string;
                  provider?: string;
                };
                if (!matchesWorkspaceLine(payload.toPhone, payload.provider)) continue;
                if (!payload.id || processedWebhookIds.current.has(payload.id)) continue;
                processedWebhookIds.current.add(payload.id);
                const senderDigits = normalizePhoneDigits(payload.fromPhone || '');
                const matchedSender = senderDigits
                  ? contactsRef.current.find(
                      (c) => normalizePhoneDigits(c.phone) === senderDigits,
                    )
                  : undefined;
                if (!document.hasFocus() || activeTabRef.current !== 'sms') {
                  const senderLabel = matchedSender?.name || payload.fromPhone || 'New sender';
                  const snippet = (payload.body || 'New text message received').trim();
                  showBrowserNotification({
                    title: `SMS from ${senderLabel}`,
                    body: snippet.length > 120 ? `${snippet.slice(0, 117)}...` : snippet,
                    tag: `sms-${payload.id}`,
                    onClick: () => {
                      if (payload.fromPhone) {
                        setPrefillSms({
                          phone: payload.fromPhone,
                          name: matchedSender?.name || '',
                        });
                      }
                      setActiveTab('sms');
                    },
                  });
                }
                // Server already persisted inbound SMS to Postgres; refresh workspace inbox.
                void fetchWorkspaceData();
              } catch {
                // Ignore malformed SSE event
              }
            }
          }
        } catch {
          // Stream aborted or disconnected; retry below if still mounted
        }
        if (controller.signal.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(8000, backoffMs + 1500);
      }
    };

    const pollPendingIncoming = async () => {
      try {
        const token = await getToken();
        const resp = await fetch('/api/calls/inbound/pending', {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!resp.ok) return;
        const data = await readJsonResponse<{ pending?: IncomingCallEvent[] }>(resp);
        const list = (data.pending || []).filter((item) =>
          matchesWorkspaceLine(item.toPhone, item.provider),
        );
        if (list.length > 0 && !incomingCallRef.current) {
          triggerIncomingCallPopup(list[0]);
        }
      } catch {
        // Ignore transient poll error
      }
    };

    void listenWebhooks();
    void pollPendingIncoming();
    const pendingInterval = setInterval(() => {
      void pollPendingIncoming();
    }, 2500);

    return () => {
      controller.abort();
      clearInterval(pendingInterval);
    };
  }, [authReady, user, accessState, activeWorkspaceId, stopInboundRing, fetchWorkspaceData]);

  const handleSignIn = async () => {
    setAuthError('');
    setAuthNotice('');
    setPortalRedirectNotice(null);
    setSigningIn(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleEmailAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthNotice('');
    setPortalRedirectNotice(null);
    if (!authEmail.trim() || !authPassword) {
      setAuthError('Please enter your email and password.');
      return;
    }
    if (authPassword.length < 6) {
      setAuthError('Password must be at least 6 characters.');
      return;
    }
    if (isTurnstileConfigured && !captchaToken) {
      setAuthError('Please complete the security verification check before continuing.');
      return;
    }
    const isTenantLockedHost = Boolean(portalBranding?.isTenantSubdomain);
    const effectiveAuthMode: 'signin' | 'signup' =
      isTenantLockedHost && !hasInviteLinkParam ? 'signin' : authMode;
    setSigningIn(true);
    try {
      if (effectiveAuthMode === 'signin') {
        await signInWithEmail(authEmail, authPassword, captchaToken || undefined);
      } else {
        const res = await signUpWithEmail(authEmail, authPassword, authName, captchaToken || undefined);
        if (res.needsEmailConfirmation) {
          setAuthNotice('Account created! Check your email inbox to confirm your address, then sign in.');
          setAuthMode('signin');
        }
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSigningIn(false);
      if (isTurnstileConfigured) {
        setCaptchaToken('');
        setCaptchaResetKey((k) => k + 1);
      }
    }
  };

  const handleSignOut = async () => {
    stopInboundRing();
    await signOutSupabase();
  };

  const handleCreateWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    setOnboardingError('');
    setSubmittingOnboarding(true);
    try {
      const token = await getToken();
      const cleanName = onboardingWorkspaceName.trim();
      const cleanSlug = normalizeClientSubdomain(onboardingSubdomain);
      const resp = await fetch('/api/auth/create-workspace', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          name: cleanName,
          brandName: cleanName,
          subdomainSlug: cleanSlug || undefined,
          accentColor: onboardingAccentColor,
        }),
      });
      const data = await readJsonResponse<{
        error?: string;
        portalUrl?: string;
        workspace?: { subdomain_slug?: string | null };
      }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not create your private portal.');
      }
      const createdUrl =
        data.portalUrl && /^https:\/\/[a-z0-9.-]+$/i.test(data.portalUrl)
          ? data.portalUrl
          : '';
      if (createdUrl) {
        let targetHost = '';
        try {
          targetHost = new URL(createdUrl).hostname.toLowerCase();
        } catch {
          targetHost = '';
        }
        const currentHost = window.location.hostname.toLowerCase();
        if (targetHost && currentHost && targetHost !== currentHost) {
          setPortalRedirectNotice({
            tone: 'success',
            message: `Your private portal is ready at ${targetHost}. Sign in there to access your workspace.`,
            portalUrl: createdUrl,
            assignedSlug: data.workspace?.subdomain_slug || cleanSlug,
          });
          await signOutSupabase();
          return;
        }
      }
      setSessionRefreshKey((k) => k + 1);
    } catch (err) {
      setOnboardingError(err instanceof Error ? err.message : 'Could not create your private portal.');
    } finally {
      setSubmittingOnboarding(false);
    }
  };

  const handleAcceptInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setOnboardingError('');
    if (!onboardingInviteToken.trim()) {
      setOnboardingError('Please enter your invite token.');
      return;
    }
    setSubmittingOnboarding(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/auth/accept-invite', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ token: onboardingInviteToken.trim() }),
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not accept invite.');
      }
      setSessionRefreshKey((k) => k + 1);
    } catch (err) {
      setOnboardingError(err instanceof Error ? err.message : 'Could not accept invite.');
    } finally {
      setSubmittingOnboarding(false);
    }
  };

  const attemptAnswerIncoming = async (targetCall: IncomingCallEvent, retryAttempt = 0) => {
    if (!user || !activeWorkspaceId) return;
    if (retryAttempt === 0) {
      if (incomingCallRef.current?.providerCallId !== targetCall.providerCallId) return;
      answeringCallIdRef.current = targetCall.providerCallId;
      unlockAudio();
      stopInboundRing();
      clearInboundRetry();
      setIncomingError('');
      setAnsweringIncoming(true);
    } else if (answeringCallIdRef.current !== targetCall.providerCallId) {
      return;
    }
    try {
      const token = await getToken();
      const resp = await fetch(`/api/calls/inbound/${encodeURIComponent(targetCall.providerCallId)}/answer`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (answeringCallIdRef.current !== targetCall.providerCallId) return;
      if (!resp.ok) {
        const errData = await readJsonResponse<{ error?: string }>(resp).catch(
          () => ({}) as { error?: string },
        );
        if (resp.status === 409) {
          setIncomingError(
            retryAttempt < 20
              ? 'Caller is on the server verification prompt — auto-connecting as soon as they press a key...'
              : errData.error ||
                  'Waiting for caller to press any key on the verification prompt. Click Answer once they press a key.',
          );
          if (retryAttempt < 20) {
            inboundRetryTimerRef.current = setTimeout(() => {
              void attemptAnswerIncoming(targetCall, retryAttempt + 1);
            }, 2000);
            return;
          }
          answeringCallIdRef.current = null;
          setAnsweringIncoming(false);
          return;
        }
        clearInboundRetry();
        answeringCallIdRef.current = null;
        setAnsweringIncoming(false);
        if (resp.status === 402) {
          setIncomingError(
            errData.error || 'Insufficient prepaid balance to answer this live call. Please top up.',
          );
          return;
        }
        if (resp.status === 410) {
          playHangupTone();
          setIncomingCall(null);
          setIncomingError('');
          return;
        }
        setIncomingError(
          errData.error || `Could not answer incoming call (HTTP ${resp.status}). Please try again.`,
        );
        return;
      }

      const answerData = await readJsonResponse<{ logId?: string }>(resp).catch(
        () => ({}) as { logId?: string },
      );
      if (answeringCallIdRef.current !== targetCall.providerCallId) return;
      clearInboundRetry();
      answeringCallIdRef.current = null;
      const logId = answerData.logId || crypto.randomUUID();
      const mode = targetCall.provider === 'local-preview' ? 'local-preview' : 'pstn';
      void fetchWorkspaceData();

      setAcceptedIncomingCall({
        logId,
        providerCallId: targetCall.providerCallId,
        mode,
        phone: targetCall.fromPhone,
        name: targetCall.contactName || '',
        startedAt: Date.now(),
        seq: Date.now(),
      });
      setIncomingCall(null);
      setIncomingError('');
      setAnsweringIncoming(false);
      setActiveTab('dialer');
    } catch (err) {
      clearInboundRetry();
      if (answeringCallIdRef.current === targetCall.providerCallId) {
        answeringCallIdRef.current = null;
        setIncomingError(
          err instanceof Error ? err.message : 'Network error answering call. Please try again.',
        );
      }
      setAnsweringIncoming(false);
    }
  };

  const handleAnswerIncoming = async () => {
    if (!incomingCall) return;
    await attemptAnswerIncoming(incomingCall, 0);
  };

  const handleDeclineIncoming = async () => {
    if (!incomingCall) return;
    const callToDecline = incomingCall;
    answeringCallIdRef.current = null;
    clearInboundRetry();
    setAnsweringIncoming(false);
    stopInboundRing();
    playHangupTone();
    setIncomingCall(null);
    setIncomingError('');
    try {
      const token = await getToken();
      await fetch(`/api/calls/inbound/${encodeURIComponent(callToDecline.providerCallId)}/decline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      // Ignore decline cleanup error
    }
  };

  const handleSelectTelephonyProvider = useCallback(
    async (nextProvider: 'telnyx' | 'twilio' | 'signalwire') => {
      if (!user || !activeWorkspaceId) return;
      setSwitchingTelephony(true);
      try {
        const token = await getToken();
        const resp = await fetch('/api/config/telephony-provider', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ provider: nextProvider }),
        });
        if (resp.ok) {
          setProviderStatus(await readJsonResponse<ProviderStatus>(resp));
        }
        if (isOwner) {
          await fetch('/api/workspace/settings', {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ telephonyProvider: nextProvider }),
          }).catch(() => {});
          await fetchWorkspaceData();
        }
      } finally {
        setSwitchingTelephony(false);
      }
    },
    [user, activeWorkspaceId, isOwner, getToken, fetchWorkspaceData],
  );

  const handleAutoSetupTelnyx = useCallback(async (): Promise<{
    ok: boolean;
    error?: string;
    connectionId?: string;
    numberLinked?: boolean;
  }> => {
    if (!user || !activeWorkspaceId) return { ok: false, error: 'Sign in first.' };
    setSettingUpTelnyx(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/config/telnyx/auto-setup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await readJsonResponse<
        ProviderStatus & { ok?: boolean; error?: string; connectionId?: string; numberLinked?: boolean }
      >(resp);
      if (!resp.ok) {
        return { ok: false, error: data.error || 'Could not configure Call Server 1 voice app.' };
      }
      setProviderStatus(data);
      if (isOwner) {
        await fetch('/api/workspace/settings', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ telephonyProvider: 'telnyx' }),
        }).catch(() => {});
        await fetchWorkspaceData();
      }
      return {
        ok: true,
        connectionId: data.connectionId,
        numberLinked: data.numberLinked,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Call Server 1 auto-setup failed.',
      };
    } finally {
      setSettingUpTelnyx(false);
    }
  }, [user, activeWorkspaceId, isOwner, getToken, fetchWorkspaceData]);

  const handleAttachTelnyxOutboundProfile = useCallback(
    async (
      profileId?: string,
    ): Promise<{ ok: boolean; error?: string; outboundProfileId?: string }> => {
      if (!user) return { ok: false, error: 'Sign in first.' };
      setSettingUpTelnyx(true);
      try {
        const token = await getToken();
        const resp = await fetch('/api/config/telnyx/outbound-profile', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ profileId: (profileId || '').trim() || undefined }),
        });
        const data = await readJsonResponse<
          ProviderStatus & { ok?: boolean; error?: string; outboundProfileId?: string }
        >(resp);
        if (!resp.ok) {
          return { ok: false, error: data.error || 'Could not attach Outbound Voice Profile.' };
        }
        setProviderStatus(data);
        return { ok: true, outboundProfileId: data.outboundProfileId };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to attach Outbound Voice Profile.',
        };
      } finally {
        setSettingUpTelnyx(false);
      }
    },
    [user, getToken],
  );

  const handleVerifySignalWire = useCallback(async (): Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }> => {
    if (!user) return { ok: false, error: 'Sign in first.' };
    try {
      const token = await getToken();
      const resp = await fetch('/api/config/signalwire/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await readJsonResponse<{ ok?: boolean; message?: string; error?: string }>(resp);
      if (!resp.ok || !data.ok) {
        return { ok: false, error: data.error || 'Call Server 3 verification failed.' };
      }
      return { ok: true, message: data.message || 'Call Server 3 credentials verified.' };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to verify Call Server 3 credentials.',
      };
    }
  }, [user, getToken]);

  const handleVerifyRvc = useCallback(async (): Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }> => {
    if (!user) return { ok: false, error: 'Sign in first.' };
    try {
      const token = await getToken();
      const resp = await fetch('/api/config/rvc/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await readJsonResponse<{ ok?: boolean; message?: string; error?: string }>(resp);
      if (!resp.ok || !data.ok) {
        return { ok: false, error: data.error || 'RVC WebSocket check failed.' };
      }
      return { ok: true, message: data.message || 'RVC WebSocket connected.' };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to test RVC WebSocket.',
      };
    }
  }, [user, getToken]);

  const handleVerifyDeepgram = useCallback(async (): Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }> => {
    if (!user) return { ok: false, error: 'Sign in first.' };
    try {
      const token = await getToken();
      const resp = await fetch('/api/config/deepgram/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await readJsonResponse<{ ok?: boolean; message?: string; error?: string }>(resp);
      if (!resp.ok || !data.ok) {
        return { ok: false, error: data.error || 'Voice STT check failed.' };
      }
      return { ok: true, message: data.message || 'Relaytone Turbo streaming STT ready.' };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to verify voice STT.',
      };
    }
  }, [user, getToken]);

  const handleSelectClonedVoice = useCallback(
    async (voice: ClonedVoice) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      const resp = await fetch(`/api/voice/${encodeURIComponent(voice.id)}/select`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not select voice.');
      }
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const handleDeleteClonedVoice = useCallback(
    async (voiceDocId: string) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      const resp = await fetch(`/api/voice/${encodeURIComponent(voiceDocId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not delete voice.');
      }
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const handleSelectActiveNumber = useCallback(
    async (phoneNumber: string, provider?: SelectableTelephonyCarrier) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      const resp = await fetch('/api/numbers/select', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ phoneNumber, provider }),
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not select active number.');
      }
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const handleReleaseNumber = useCallback(
    async (numberId: string, _phoneNumber: string) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      const resp = await fetch(`/api/numbers/${encodeURIComponent(numberId)}/release`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not release number.');
      }
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const refreshCarrierBalances = useCallback(async (): Promise<CarrierBalanceSnapshot | null> => {
    if (!user) return null;
    try {
      const token = await getToken();
      const resp = await fetch('/api/billing/balance', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) return null;
      const snap = await readJsonResponse<CarrierBalanceSnapshot>(resp);
      setCarrierBalances(snap);
      return snap;
    } catch {
      return null;
    }
  }, [user, getToken]);

  const handleRequestTopup = useCallback(
    async (amountCents: number, note?: string) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      const resp = await fetch('/api/wallet/request-topup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ amountCents, note }),
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not submit top-up request.');
      }
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const handleMarkNotificationsRead = useCallback(
    async (notificationIds?: string[]) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      await fetch('/api/notifications/read', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ notificationIds }),
      }).catch(() => {});
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const handleAdminTopup = useCallback(
    async (targetUserId: string, amountCents: number, note?: string) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      const resp = await fetch(`/api/admin/wallets/${encodeURIComponent(targetUserId)}/topup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ amountCents, note }),
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not top up user wallet.');
      }
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const handleAdminSetBalance = useCallback(
    async (
      targetUserId: string,
      balanceCents: number,
      lowBalanceThresholdCents?: number,
      note?: string,
    ) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      const resp = await fetch(`/api/admin/wallets/${encodeURIComponent(targetUserId)}/balance`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ balanceCents, lowBalanceThresholdCents, note }),
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not update user balance.');
      }
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const handleQuickRequestTopup = async () => {
    setQuickTopupSubmitting(true);
    setQuickTopupMessage('');
    try {
      await handleRequestTopup(2000, 'Quick $20 top-up request from low-balance alert banner');
      setQuickTopupMessage('Top-up request for $20.00 sent to admin.');
    } catch (err) {
      setQuickTopupMessage(err instanceof Error ? err.message : 'Could not send top-up request.');
    } finally {
      setQuickTopupSubmitting(false);
    }
  };

  const handleLoadSamples = async () => {
    if (!user || !activeWorkspaceId) return;
    setSeedingSamples(true);
    try {
      const token = await getToken();
      await fetch('/api/workspace/seed-samples', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      await fetchWorkspaceData();
    } finally {
      setSeedingSamples(false);
    }
  };

  const queueSaveUserSettingsToSupabase = useCallback(
    (patch: {
      agents?: VoiceAgentConfig[];
      agentSafety?: AgentSafetySettings;
      campaigns?: OutboundCampaignDraft[];
      businessVerification?: BusinessVerificationRecord;
      supportTickets?: SupportTicket[];
    }) => {
      if (!activeWorkspaceId || !user?.uid) return;
      lastLocalSettingsEditAtRef.current = Date.now();
      pendingUserSettingsPatchRef.current = {
        ...pendingUserSettingsPatchRef.current,
        ...patch,
      };
      if (userSettingsSaveTimerRef.current) {
        clearTimeout(userSettingsSaveTimerRef.current);
      }
      userSettingsSaveTimerRef.current = setTimeout(() => {
        userSettingsSaveTimerRef.current = null;
        const payload = { ...pendingUserSettingsPatchRef.current };
        pendingUserSettingsPatchRef.current = {};
        void (async () => {
          try {
            const token = await getToken();
            if (!token) return;
            await fetch('/api/user/agent-settings', {
              method: 'PUT',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify(payload),
            });
          } catch {
            // Keep per-user local cache intact on transient network failure
          }
        })();
      }, 280);
    },
    [activeWorkspaceId, user?.uid, getToken],
  );

  if (!authReady || (user && accessState === 'checking')) {
    return (
      <div className="min-h-screen app-glass-canvas flex items-center justify-center p-6">
        <div className="glass-auth-card rounded-2xl px-6 py-4 flex items-center gap-3 text-sm font-semibold text-[#140f45]">
          <RelaytoneBrandMark size={26} />
          <span>Loading workspace...</span>
        </div>
      </div>
    );
  }

  if (!user) {
    const loginBrandName = portalBranding?.matched
      ? portalBranding.brandName
      : 'Relaytone';
    const loginTagline =
      portalBranding?.matched && portalBranding.tagline
        ? portalBranding.tagline
        : 'AI Voice Agents, Browser Calls & Global SMS';
    const loginGreeting =
      portalBranding?.matched && portalBranding.personalGreeting
        ? portalBranding.personalGreeting
        : portalBranding?.matched
          ? `Sign in to access ${loginBrandName}'s private phone lines, cloned voices, and messages.`
          : 'Sign in or create your workspace with dedicated phone numbers, studio-grade voice agents, and global SMS.';
    const loginTheme = getBrandTheme(portalBranding?.matched ? portalBranding.accentColor : 'teal');
    const loginLogoUrl = portalBranding?.matched ? portalBranding.logoUrl : '';
    const isTenantLockedHost = Boolean(portalBranding?.isTenantSubdomain);
    const shouldShowAuthPortal =
      showAuthPortal ||
      isTenantLockedHost ||
      hasInviteLinkParam ||
      Boolean(portalRedirectNotice) ||
      Boolean(authError) ||
      Boolean(authNotice);

    if (!shouldShowAuthPortal) {
      return (
        <LandingHomePage
          onOpenApp={(mode) => {
            setAuthMode(mode === 'signup' ? 'signup' : 'signin');
            setShowAuthPortal(true);
            window.scrollTo({ top: 0, behavior: 'auto' });
          }}
        />
      );
    }

    const allowSelfSignup = !isTenantLockedHost || hasInviteLinkParam;
    const effectiveAuthMode: 'signin' | 'signup' = allowSelfSignup ? authMode : 'signin';
    const loginSubdomainLabel = portalBranding?.matched && portalBranding.slug
      ? portalBranding.baseDomain
        ? `${portalBranding.slug}.${portalBranding.baseDomain}`
        : `${portalBranding.slug} · Private Portal`
      : '';

    return (
      <div className="relative min-h-screen rt-auth-canvas flex items-center justify-center p-6 overflow-hidden">
        <img
          src={omnichannelGrainBg}
          alt=""
          aria-hidden="true"
          className="rt-auth-bg-img"
        />
        <div className="rt-auth-grain" aria-hidden="true" />
        <div className="rt-auth-waves" aria-hidden="true">
          <svg
            viewBox="0 0 1440 900"
            preserveAspectRatio="xMidYMid slice"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <defs>
              <linearGradient id="rtAuthMicWave" x1="0%" y1="50%" x2="100%" y2="50%">
                <stop offset="0%" stopColor="#9488f5" stopOpacity="0.06" />
                <stop offset="18%" stopColor="#8578f2" stopOpacity="0.34" />
                <stop offset="50%" stopColor="#6c5ce7" stopOpacity="0.44" />
                <stop offset="82%" stopColor="#8578f2" stopOpacity="0.34" />
                <stop offset="100%" stopColor="#9488f5" stopOpacity="0.06" />
              </linearGradient>
              <linearGradient id="rtAuthMicEcho" x1="0%" y1="50%" x2="100%" y2="50%">
                <stop offset="0%" stopColor="#72c4b4" stopOpacity="0.04" />
                <stop offset="28%" stopColor="#7db8d6" stopOpacity="0.22" />
                <stop offset="50%" stopColor="#b09cf6" stopOpacity="0.26" />
                <stop offset="72%" stopColor="#e5a98b" stopOpacity="0.22" />
                <stop offset="100%" stopColor="#72c4b4" stopOpacity="0.04" />
              </linearGradient>
            </defs>

            {/* Subtle horizontal center baseline */}
            <line
              x1="0"
              y1="450"
              x2="1440"
              y2="450"
              stroke="url(#rtAuthMicWave)"
              strokeWidth="1.2"
              strokeOpacity="0.4"
            />

            {/* Soft outer harmonic sound-wave aura */}
            <g className="rt-auth-wave-secondary">
              {Array.from({ length: 112 }).map((_, idx) => {
                const x = 14 + idx * 12.7;
                const pos = idx / 111;
                const bell = Math.pow(Math.sin(pos * Math.PI), 0.72);
                const speechCluster =
                  0.25 +
                  0.48 * Math.abs(Math.sin(idx * 0.34 + 0.8)) +
                  0.36 * Math.abs(Math.cos(idx * 0.14 - 0.5));
                const halfH = Math.max(5, Math.round(bell * speechCluster * 145));
                return (
                  <rect
                    key={`echo-${idx}`}
                    x={(x - 2).toFixed(1)}
                    y={450 - halfH}
                    width="4"
                    height={halfH * 2}
                    rx="2"
                    fill="url(#rtAuthMicEcho)"
                  />
                );
              })}
            </g>

            {/* Pure crisp audio sound-wave bars */}
            <g className="rt-auth-wave-primary">
              {Array.from({ length: 112 }).map((_, idx) => {
                const x = 14 + idx * 12.7;
                const pos = idx / 111;
                const bell = Math.pow(Math.sin(pos * Math.PI), 0.85);
                const cadence =
                  0.16 +
                  0.54 * Math.abs(Math.sin(idx * 0.52 + 0.3)) +
                  0.42 * Math.abs(Math.sin(idx * 0.21 - 1.1));
                const halfH = Math.max(4, Math.round(bell * cadence * 112));
                return (
                  <rect
                    key={`wave-${idx}`}
                    className="rt-auth-mic-bar"
                    x={(x - 1.5).toFixed(1)}
                    y={450 - halfH}
                    width="3"
                    height={halfH * 2}
                    rx="1.5"
                    fill="url(#rtAuthMicWave)"
                    style={{
                      animationDelay: `${((idx % 16) * 0.11).toFixed(2)}s`,
                    }}
                  />
                );
              })}
            </g>
          </svg>
        </div>
        <div className="relative z-10 max-w-md w-full glass-auth-card rounded-[28px] p-7 sm:p-8 space-y-6">
          {!isTenantLockedHost && (
            <button
              type="button"
              onClick={() => setShowAuthPortal(false)}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#5c628a] hover:text-[#140f45] transition-colors cursor-pointer"
            >
              <span aria-hidden="true">←</span> Back to home
            </button>
          )}
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              {isValidRasterLogoDataUrl(loginLogoUrl) ? (
                <img
                  src={loginLogoUrl}
                  alt={loginBrandName}
                  className="w-10 h-10 rounded-xl object-cover border border-[#140f45]/10 shrink-0"
                />
              ) : portalBranding?.matched ? (
                <div
                  className={`w-10 h-10 rounded-xl flex items-center justify-center text-sm font-bold shrink-0 ${loginTheme.badgeBg}`}
                >
                  {getBrandInitials(loginBrandName)}
                </div>
              ) : (
                <RelaytoneBrandMark size={40} className="shrink-0" />
              )}
              <div className="min-w-0">
                <div className="font-display text-lg font-extrabold tracking-tight text-[#140f45] truncate">
                  {loginBrandName}
                </div>
                {loginSubdomainLabel && (
                  <div className="text-xs font-mono text-[#6a7099] truncate">
                    {loginSubdomainLabel}
                  </div>
                )}
              </div>
            </div>
            <h1 className="font-display text-2xl font-extrabold tracking-tight text-[#140f45] leading-tight">
              {loginTagline}
            </h1>
            <p className="text-sm text-[#4e5478] leading-relaxed">{loginGreeting}</p>
          </div>

          {!isSupabaseConfigured && (
            <p className="text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-xl p-3">
              Sign-in is temporarily unavailable while services finish starting. Please try again in a moment.
            </p>
          )}

          {portalRedirectNotice && (
            <div
              className={`rounded-xl border p-3.5 space-y-2.5 text-sm ${
                portalRedirectNotice.tone === 'success'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                  : 'bg-amber-50 border-amber-200 text-amber-950'
              }`}
            >
              <p className="leading-relaxed">{portalRedirectNotice.message}</p>
              {portalRedirectNotice.portalUrl && (
                <a
                  href={portalRedirectNotice.portalUrl}
                  className={`inline-flex h-9 px-3.5 items-center text-xs font-bold rounded-lg transition-colors ${
                    portalRedirectNotice.tone === 'success'
                      ? 'bg-[#c9ff5c] hover:bg-[#befa4b] text-[#140f45] border border-[#140f45]/12'
                      : 'bg-amber-600 hover:bg-amber-700 text-white'
                  }`}
                >
                  Open My Subdomain
                </a>
              )}
            </div>
          )}

          {authNotice && (
            <p className="text-sm text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl p-3">
              {authNotice}
            </p>
          )}

          {authError && (
            <p className="text-sm text-rose-800 bg-rose-50 border border-rose-200 rounded-xl p-3">
              {authError}
            </p>
          )}

          <button
            type="button"
            onClick={handleSignIn}
            disabled={signingIn || !isSupabaseConfigured}
            className="w-full h-11 px-4 inline-flex items-center justify-center gap-2.5 text-sm font-semibold text-[#140f45] bg-white border border-[#140f45]/15 hover:bg-[#f6f7fc] hover:border-[#140f45]/25 disabled:opacity-55 rounded-xl transition-all cursor-pointer shadow-2xs"
          >
            <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="#4285F4"
                d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
              />
              <path
                fill="#34A853"
                d="M12.255 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96h-3.98v3.09C3.515 21.3 7.565 24 12.255 24z"
              />
              <path
                fill="#FBBC05"
                d="M5.525 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62h-3.98a11.86 11.86 0 000 10.76l3.98-3.09z"
              />
              <path
                fill="#EA4335"
                d="M12.255 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C18.205 1.19 15.495 0 12.255 0c-4.69 0-8.74 2.7-10.71 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
              />
            </svg>
            <span>Continue with Google</span>
          </button>

          <div className="relative flex items-center py-0.5">
            <div className="flex-grow border-t border-[#140f45]/10" />
            <span className="shrink mx-3 text-[11px] font-semibold uppercase tracking-widest text-[#7c82a8]">
              or
            </span>
            <div className="flex-grow border-t border-[#140f45]/10" />
          </div>

          {allowSelfSignup && (
            <div className="flex border border-[#140f45]/10 rounded-xl p-1 bg-[#f5f6fb]">
              <button
                type="button"
                onClick={() => {
                  setAuthMode('signin');
                  setAuthError('');
                  setCaptchaToken('');
                  setCaptchaResetKey((k) => k + 1);
                }}
                className={`flex-1 h-9 text-xs font-bold rounded-lg transition-all cursor-pointer ${
                  effectiveAuthMode === 'signin'
                    ? 'bg-white text-[#140f45] shadow-xs ring-1 ring-[#140f45]/8'
                    : 'text-[#5c628a] hover:text-[#140f45]'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthMode('signup');
                  setAuthError('');
                  setCaptchaToken('');
                  setCaptchaResetKey((k) => k + 1);
                }}
                className={`flex-1 h-9 text-xs font-bold rounded-lg transition-all cursor-pointer ${
                  effectiveAuthMode === 'signup'
                    ? 'bg-white text-[#140f45] shadow-xs ring-1 ring-[#140f45]/8'
                    : 'text-[#5c628a] hover:text-[#140f45]'
                }`}
              >
                Create Account
              </button>
            </div>
          )}

          <form onSubmit={handleEmailAuth} className="space-y-3.5">
            {effectiveAuthMode === 'signup' && (
              <div>
                <label className="block text-xs font-semibold text-[#2d325a] mb-1.5">Full name</label>
                <input
                  type="text"
                  value={authName}
                  onChange={(e) => setAuthName(e.target.value)}
                  placeholder="Alex Rivera"
                  autoComplete="name"
                  className={`w-full h-11 px-3.5 text-sm border border-[#140f45]/14 rounded-xl focus:outline-none focus:ring-2 ${loginTheme.ringFocus}`}
                />
              </div>
            )}
            <div>
              <label className="block text-xs font-semibold text-[#2d325a] mb-1.5">Email</label>
              <input
                type="email"
                required
                value={authEmail}
                onChange={(e) => setAuthEmail(e.target.value)}
                placeholder="you@company.com"
                autoComplete="email"
                className={`w-full h-11 px-3.5 text-sm border border-[#140f45]/14 rounded-xl focus:outline-none focus:ring-2 ${loginTheme.ringFocus}`}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-[#2d325a] mb-1.5">Password</label>
              <input
                type="password"
                required
                minLength={6}
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                placeholder="At least 6 characters"
                autoComplete={effectiveAuthMode === 'signin' ? 'current-password' : 'new-password'}
                className={`w-full h-11 px-3.5 text-sm border border-[#140f45]/14 rounded-xl focus:outline-none focus:ring-2 ${loginTheme.ringFocus}`}
              />
            </div>
            <TurnstileWidget
              action={effectiveAuthMode}
              resetKey={captchaResetKey}
              onToken={setCaptchaToken}
            />
            <button
              type="submit"
              disabled={signingIn || !isSupabaseConfigured || (isTurnstileConfigured && !captchaToken)}
              className={`w-full h-11 px-4 text-sm font-bold disabled:opacity-55 rounded-xl transition-all cursor-pointer shadow-xs ${loginTheme.primaryBg} ${loginTheme.primaryHover} ${loginTheme.primaryText}`}
            >
              {signingIn
                ? 'Please wait...'
                : effectiveAuthMode === 'signin'
                  ? 'Sign In with Email'
                  : 'Create My Private Account'}
            </button>
          </form>

          <div className="space-y-2 pt-1 border-t border-[#140f45]/8">
            <p className="text-xs text-[#6a7099] leading-relaxed">
              {isTenantLockedHost
                ? 'Private team portal — access is restricted to existing members and invited staff.'
                : 'Your account includes a private subdomain, dedicated phone numbers, studio voice cloning, and isolated call & SMS history.'}
            </p>
            <p className="text-xs text-[#6a7099]">
              Need help?{' '}
              <a
                href="mailto:support@relaytones.com"
                className="font-semibold text-[#140f45] hover:underline"
              >
                support@relaytones.com
              </a>
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (accessState === 'migrations_needed') {
    return (
      <div className="min-h-screen app-glass-canvas flex items-center justify-center p-6">
        <div className="max-w-md w-full glass-auth-card rounded-[28px] p-8 space-y-5">
          <div className="space-y-2">
            <RelaytoneBrandMark size={36} />
            <h1 className="font-display text-xl font-extrabold text-[#140f45]">
              Portal Services Initializing
            </h1>
            <p className="text-sm text-[#4e5478] leading-relaxed">
              Signed in as <span className="font-mono font-semibold text-[#140f45]">{user.email}</span>. We are finishing setup for your private portal. Please wait a moment and try again.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSessionRefreshKey((k) => k + 1)}
              className="h-10 px-4 text-sm font-bold text-[#140f45] bg-[#c9ff5c] hover:bg-[#befa4b] border border-[#140f45]/12 rounded-xl transition-colors cursor-pointer"
            >
              Try Again
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="h-10 px-4 text-sm font-semibold text-[#2d325a] bg-white border border-[#140f45]/14 hover:bg-[#f5f6fb] rounded-xl transition-colors cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (accessState === 'onboarding') {
    const onboardingTheme = getBrandTheme(onboardingAccentColor);
    const onboardingBaseDomain = portalBranding?.baseDomain || '';
    const previewOnboardingSlug = normalizeClientSubdomain(onboardingSubdomain) || 'your-name';
    const isTenantOnboardingLocked = Boolean(
      tenantSubdomainLock || portalBranding?.isTenantSubdomain,
    );

    return (
      <div className="relative min-h-screen app-glass-canvas flex items-center justify-center p-6 overflow-hidden">
        <div className="relative z-10 max-w-lg w-full glass-auth-card rounded-[28px] p-7 sm:p-8 space-y-6">
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-2">
              <div className="flex items-center gap-2.5">
                <RelaytoneBrandMark size={30} />
                <span className="font-display text-xs font-extrabold text-[#5b3df5] tracking-wider uppercase">
                  Workspace Setup
                </span>
              </div>
              <h1 className="font-display text-2xl font-extrabold text-[#140f45]">
                {isTenantOnboardingLocked ? 'Invite Required' : 'Claim Your Personal Portal'}
              </h1>
              <p className="text-sm text-[#4e5478] leading-relaxed">
                Signed in as <span className="font-mono font-medium text-[#140f45]">{user.email}</span>.{' '}
                {isTenantOnboardingLocked
                  ? 'This private subdomain only allows invited team members. Enter your invite token below to join.'
                  : 'Name your private calling studio and pick your personal subdomain address.'}
              </p>
            </div>
            <button
              type="button"
              onClick={handleSignOut}
              className="h-9 px-3 text-xs font-semibold text-[#2d325a] bg-white border border-[#140f45]/14 hover:bg-[#f5f6fb] rounded-xl shrink-0 cursor-pointer"
            >
              Sign Out
            </button>
          </div>

          {onboardingError && (
            <p className="text-sm text-rose-800 bg-rose-50 border border-rose-200 rounded-xl p-3">
              {onboardingError}
            </p>
          )}

          {!isTenantOnboardingLocked && (
            <form onSubmit={handleCreateWorkspace} className="space-y-4 border-b border-[#140f45]/10 pb-6">
              <div>
                <label className="block text-xs font-semibold text-[#2d325a] mb-1.5">
                  Your Brand / Portal Name
                </label>
                <input
                  type="text"
                  required
                  maxLength={80}
                  value={onboardingWorkspaceName}
                  onChange={(e) => {
                    setOnboardingWorkspaceName(e.target.value);
                    if (!onboardingSubdomain) {
                      setOnboardingSubdomain(normalizeClientSubdomain(e.target.value));
                    }
                  }}
                  placeholder="Alex Voice Studio"
                  className={`w-full h-11 px-3.5 text-sm border border-[#140f45]/14 rounded-xl focus:outline-none focus:ring-2 ${onboardingTheme.ringFocus}`}
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#2d325a] mb-1.5">
                  Your Personal Subdomain
                </label>
                <div className="flex items-stretch rounded-xl border border-[#140f45]/14 bg-white overflow-hidden">
                  <input
                    type="text"
                    maxLength={32}
                    value={onboardingSubdomain}
                    onChange={(e) => setOnboardingSubdomain(e.target.value.toLowerCase())}
                    placeholder="alex-studio"
                    className="flex-1 min-w-0 h-11 px-3.5 text-sm font-mono text-[#140f45] bg-transparent border-0 focus:outline-none"
                  />
                  <span className="px-3 flex items-center text-xs font-mono text-[#6a7099] bg-[#f5f6fb] border-l border-[#140f45]/10 whitespace-nowrap">
                    {onboardingBaseDomain ? `.${onboardingBaseDomain}` : '· private link'}
                  </span>
                </div>
                <p className="text-[11px] text-[#6a7099] mt-1.5">
                  Your private portal address:{' '}
                  <span className="font-mono text-[#140f45]">
                    {onboardingBaseDomain
                      ? `https://${previewOnboardingSlug}.${onboardingBaseDomain}`
                      : `${previewOnboardingSlug}`}
                  </span>
                </p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#2d325a] mb-2">
                  Theme Accent Color
                </label>
                <div className="flex flex-wrap gap-2">
                  {BRAND_THEME_LIST.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setOnboardingAccentColor(opt.id)}
                      className={`h-8 px-2.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 transition-all cursor-pointer ${
                        onboardingAccentColor === opt.id
                          ? 'border-[#140f45] bg-[#f5f6fb] text-[#140f45] ring-1 ring-[#140f45]'
                          : 'border-[#140f45]/12 bg-white text-[#4e5478] hover:bg-[#f7f8fc]'
                      }`}
                    >
                      <span
                        className="w-3 h-3 rounded-full ring-1 ring-[#140f45]/15"
                        style={{ backgroundColor: opt.swatchHex }}
                      />
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="submit"
                disabled={submittingOnboarding}
                className={`w-full h-11 px-4 text-sm font-bold disabled:opacity-55 rounded-xl transition-all cursor-pointer shadow-xs ${onboardingTheme.primaryBg} ${onboardingTheme.primaryHover} ${onboardingTheme.primaryText}`}
              >
                {submittingOnboarding ? 'Creating Your Portal...' : 'Launch My Private Portal'}
              </button>
            </form>
          )}

          <form onSubmit={handleAcceptInvite} className="space-y-3">
            <label className="block text-xs font-semibold text-[#2d325a]">
              Have an invite token? Join an existing team portal
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={onboardingInviteToken}
                onChange={(e) => setOnboardingInviteToken(e.target.value)}
                placeholder="Paste invite token"
                className="flex-1 h-10 px-3.5 text-sm border border-[#140f45]/14 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#5b3df5]/25 focus:border-[#5b3df5]"
              />
              <button
                type="submit"
                disabled={submittingOnboarding}
                className="h-10 px-4 text-sm font-semibold text-[#140f45] bg-[#f5f6fb] border border-[#140f45]/12 hover:bg-[#eceef9] disabled:opacity-55 rounded-xl whitespace-nowrap cursor-pointer"
              >
                Join Portal
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  if (accessState === 'denied') {
    return (
      <div className="min-h-screen app-glass-canvas flex items-center justify-center p-6">
        <div className="max-w-md w-full glass-auth-card rounded-[28px] p-8 space-y-5">
          <div className="space-y-2">
            <RelaytoneBrandMark size={36} />
            <h1 className="font-display text-xl font-extrabold text-[#140f45]">
              Workspace Access Suspended
            </h1>
            <p className="text-sm text-[#4e5478] leading-relaxed">
              You are signed in as <span className="font-mono font-semibold text-[#140f45]">{user.email}</span>, whose access is currently inactive in this workspace.
            </p>
            {onboardingError && (
              <p className="text-sm text-rose-800 bg-rose-50 border border-rose-200 rounded-xl p-3">
                {onboardingError}
              </p>
            )}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSessionRefreshKey((k) => k + 1)}
              className="h-10 px-4 text-sm font-bold text-[#140f45] bg-[#c9ff5c] hover:bg-[#befa4b] border border-[#140f45]/12 rounded-xl transition-colors cursor-pointer"
            >
              Check Access Again
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="h-10 px-4 text-sm font-semibold text-[#2d325a] bg-white border border-[#140f45]/14 hover:bg-[#f5f6fb] rounded-xl transition-colors cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const navGroups: Array<{
    group: string;
    items: Array<{ id: ActiveTab; label: string; icon: React.ComponentType<{ size?: number; className?: string }> }>;
  }> = [
    {
      group: 'Calling',
      items: [
        { id: 'home', label: 'Home', icon: DashHomeIcon },
        { id: 'dialer', label: 'Dialer', icon: DashDialerIcon },
        { id: 'sms', label: 'Messages', icon: DashMessagesIcon },
        { id: 'whatsapp', label: 'WhatsApp', icon: DashWhatsAppIcon },
        { id: 'contacts', label: 'Contacts', icon: DashContactsIcon },
      ],
    },
    {
      group: 'Build',
      items: [
        { id: 'agents', label: 'Agents', icon: DashAgentsIcon },
        { id: 'analytics', label: 'Analytics', icon: DashAnalyticsIcon },
        { id: 'voice', label: 'Voice', icon: DashVoiceIcon },
      ],
    },
    {
      group: 'Account',
      items: [
        { id: 'account', label: 'Account', icon: DashAccountIcon },
        { id: 'business', label: 'Business', icon: DashBusinessIcon },
        { id: 'numbers', label: 'Numbers', icon: DashNumbersIcon },
        { id: 'branding', label: 'Brand', icon: DashBrandIcon },
        { id: 'staff', label: 'Team', icon: DashTeamIcon },
        { id: 'stack', label: 'Rates', icon: DashRatesIcon },
      ],
    },
  ];

  const mobileTabItems: Array<{
    id: ActiveTab;
    label: string;
    icon: React.ComponentType<{ size?: number; className?: string }>;
  }> = [
    { id: 'home', label: 'Home', icon: DashHomeIcon },
    { id: 'dialer', label: 'Dialer', icon: DashDialerIcon },
    { id: 'sms', label: 'Messages', icon: DashMessagesIcon },
    { id: 'agents', label: 'Agents', icon: DashAgentsIcon },
    { id: 'account', label: 'Account', icon: DashAccountIcon },
  ];

  const pageMeta: Record<ActiveTab, { title: string; subtitle: string }> = {
    home: {
      title: 'What would you like to do?',
      subtitle: 'Jump into calls, texts and agents.',
    },
    dialer: {
      title: 'Cloned-voice dialer',
      subtitle: 'Call customers in your own voice.',
    },
    sms: {
      title: 'SMS messages',
      subtitle: 'Send and track texts from your business line.',
    },
    whatsapp: {
      title: 'WhatsApp',
      subtitle: 'Business messaging and voice workflows on WhatsApp.',
    },
    contacts: {
      title: 'Contacts',
      subtitle: 'The people you call and text.',
    },
    agents: {
      title: 'Agents',
      subtitle: 'Set up voice agents, API tools, campaigns, and call logs.',
    },
    analytics: {
      title: 'Analytics & QA',
      subtitle: 'Call performance, AI resolution, urgent flags, and compliance reporting.',
    },
    voice: {
      title: 'Voice studio',
      subtitle: 'Manage your voices and ready-made scripts.',
    },
    account: {
      title: 'Account settings',
      subtitle: 'Your profile, security and alerts.',
    },
    business: {
      title: 'Business and support',
      subtitle: 'Register your business and get help.',
    },
    numbers: {
      title: 'Numbers and balance',
      subtitle: 'Your lines, credit and alerts.',
    },
    branding: {
      title: 'Brand and subdomain',
      subtitle: 'Make the portal look like your business.',
    },
    staff: {
      title: 'Team access',
      subtitle: 'Choose who can work in this account.',
    },
    stack: {
      title: 'Rates and call server',
      subtitle: 'See what calls and messages cost.',
    },
  };

  const activeTheme = getBrandTheme(workspace?.brandAccentColor);
  const dashAccentHex =
    workspace?.brandAccentColor && workspace.brandAccentColor !== 'teal'
      ? activeTheme.swatchHex
      : '#5b3df5';
  const displayBrandName = workspace?.brandName || workspace?.name || 'Relaytone';
  const displaySubdomain = workspace?.subdomainSlug
    ? workspace.portalBaseDomain
      ? `${workspace.subdomainSlug}.${workspace.portalBaseDomain}`
      : `${workspace.subdomainSlug}`
    : 'relaytone.app';
  const activeMeta = pageMeta[activeTab] || pageMeta.home;
  const activeLineDisplay = workspace?.phoneNumber || 'No number bought';
  const walletBalanceCents = wallet ? wallet.balanceCents : (workspace?.balanceCents ?? 0);
  const walletBalanceUsd =
    wallet && typeof wallet.balanceUsd === 'number' && Number.isFinite(wallet.balanceUsd)
      ? wallet.balanceUsd
      : walletBalanceCents / 100;
  const lowBalanceThresholdCents = wallet?.lowBalanceThresholdCents ?? 400;
  const isZeroBalance = Boolean(wallet && walletBalanceUsd <= 0);
  const isLowBalance = Boolean(wallet && wallet.balanceCents <= lowBalanceThresholdCents);
  const unreadAlertCount = notifications.filter((n) => !n.read).length;
  const hasSubCentBalance =
    Math.abs(Math.abs(walletBalanceUsd) - Math.round(Math.abs(walletBalanceUsd) * 100) / 100) > 0.00005;
  const balanceDisplay = `$${walletBalanceUsd.toFixed(hasSubCentBalance ? 3 : 2)}`;

  const viewingDifferentSubdomain = Boolean(
    portalBranding?.matched &&
      portalBranding.slug &&
      workspace?.subdomainSlug &&
      portalBranding.slug.toLowerCase() !== workspace.subdomainSlug.toLowerCase(),
  );

  const navigateTo = (tab: ActiveTab) => {
    setActiveTab(tab);
    setMobileNavOpen(false);
    setAlertsOpen(false);
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  const handleSaveAgentsList = (next: VoiceAgentConfig[]) => {
    setAgents(next);
    if (activeWorkspaceId && user?.uid) {
      saveWorkspaceAgents(activeWorkspaceId, user.uid, next);
      queueSaveUserSettingsToSupabase({ agents: next });
    }
  };

  const handleSaveSafetyConfig = (next: AgentSafetySettings) => {
    setAgentSafety(next);
    if (activeWorkspaceId && user?.uid) {
      saveAgentSafety(activeWorkspaceId, user.uid, next);
      queueSaveUserSettingsToSupabase({ agentSafety: next });
    }
  };

  const handleSaveCampaignList = (next: OutboundCampaignDraft[]) => {
    setCampaigns(next);
    if (activeWorkspaceId && user?.uid) {
      saveCampaigns(activeWorkspaceId, user.uid, next);
      queueSaveUserSettingsToSupabase({ campaigns: next });
    }
  };

  const handleSaveVerificationRecord = (next: BusinessVerificationRecord) => {
    setBusinessVerification(next);
    if (activeWorkspaceId && user?.uid) {
      saveBusinessVerification(activeWorkspaceId, user.uid, next);
      queueSaveUserSettingsToSupabase({ businessVerification: next });
    }
  };

  const handleSaveSupportTickets = (next: SupportTicket[]) => {
    setSupportTickets(next);
    if (activeWorkspaceId && user?.uid) {
      saveSupportTickets(activeWorkspaceId, user.uid, next);
      queueSaveUserSettingsToSupabase({ supportTickets: next });
    }
  };

  const renderBrandLockup = () => (
    <button
      type="button"
      onClick={() => navigateTo('branding')}
      className="rt-dash-brand"
      title="Customize your personal brand & subdomain"
    >
      {isValidRasterLogoDataUrl(workspace?.brandLogoUrl) ? (
        <img
          src={workspace?.brandLogoUrl}
          alt={displayBrandName}
          className="w-8 h-8 rounded-lg object-cover border border-[#140f45]/10 shrink-0"
        />
      ) : workspace?.brandName && workspace.brandName !== 'Relaytone' ? (
        <div
          className="w-8 h-8 rounded-lg flex items-center justify-center text-xs font-extrabold text-white shrink-0"
          style={{ backgroundColor: '#140f45' }}
        >
          {getBrandInitials(displayBrandName)}
        </div>
      ) : (
        <RelaytoneBrandMark size={32} className="shrink-0" />
      )}
      <span className="rt-dash-brand-text">
        <b className="rt-dash-brand-name">{displayBrandName}</b>
        <small className="rt-dash-brand-sub">{displaySubdomain}</small>
      </span>
    </button>
  );

  return (
    <div
      className={`rt-dash-shell ${mobileNavOpen ? 'nav-open' : ''}`}
      style={{ '--rt-vio': dashAccentHex } as React.CSSProperties}
    >
      {/* Left Fixed Frosted White-Glass Sidebar */}
      <aside className="rt-dash-aside" aria-label="Workspace navigation">
        <div className="flex items-center justify-between gap-1">
          {renderBrandLockup()}
          {mobileNavOpen && (
            <button
              type="button"
              onClick={() => setMobileNavOpen(false)}
              className="p-1.5 text-[#62678a] hover:text-[#140f45] cursor-pointer md:hidden"
              aria-label="Close navigation"
            >
              <DashCloseIcon size={18} />
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            navigateTo('home');
            setTimeout(() => taskInputRef.current?.focus(), 60);
          }}
          className="rt-dash-find"
        >
          <span className="inline-flex items-center gap-2 truncate">
            <DashSearchIcon size={15} />
            <span className="truncate">Search or start a task</span>
          </span>
          <kbd>Ctrl K</kbd>
        </button>

        <nav className="rt-dash-nav" aria-label="Main">
          {navGroups.map(({ group, items }) => (
            <div key={group}>
              <div className="rt-dash-grp">{group}</div>
              {items.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => navigateTo(item.id)}
                    className={`rt-dash-link ${active ? 'on' : ''}`}
                    aria-current={active ? 'page' : undefined}
                  >
                    <Icon size={18} className="shrink-0" />
                    <span className="flex-1 truncate">{item.label}</span>
                    {item.id === 'numbers' && unreadAlertCount > 0 && (
                      <span className="text-[11px] font-mono tabular-nums font-bold text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded-full">
                        {unreadAlertCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        <button
          type="button"
          onClick={() => navigateTo('numbers')}
          className="rt-dash-credit"
          title="View prepaid wallet balance and dedicated phone numbers"
        >
          <small>Balance</small>
          <b
            className={
              isZeroBalance ? 'text-rose-700' : isLowBalance ? 'text-amber-700' : ''
            }
          >
            {balanceDisplay}
          </b>
          <span>Add funds</span>
        </button>
      </aside>

      {/* Mobile Drawer Scrim */}
      <div
        className="rt-scrim"
        aria-hidden="true"
        onClick={() => setMobileNavOpen(false)}
      />

      {/* Mobile Sticky Top Header */}
      <div className="rt-mtop">
        <button
          type="button"
          onClick={() => setMobileNavOpen(true)}
          className="rt-bell-btn"
          aria-label="Open menu"
          aria-expanded={mobileNavOpen}
        >
          <DashMenuIcon size={19} />
        </button>
        {renderBrandLockup()}
        <button
          type="button"
          onClick={() => navigateTo('numbers')}
          className={`rt-tag cursor-pointer border-0 ${
            isZeroBalance ? 'bg-rose-100! text-rose-800!' : isLowBalance ? 'rt-tag-warn' : ''
          }`}
        >
          {balanceDisplay}
        </button>
        <button
          type="button"
          onClick={() => setAlertsOpen((o) => !o)}
          className="rt-bell-btn"
          aria-label="Notifications"
          aria-expanded={alertsOpen}
        >
          {notifPermission === 'granted' && notifEnabled ? (
            <DashBellRingIcon size={18} />
          ) : notifPermission === 'denied' || (notifPermission === 'granted' && !notifEnabled) ? (
            <DashBellOffIcon size={18} />
          ) : (
            <DashBellIcon size={18} />
          )}
          {(unreadAlertCount > 0 || notifPermission === 'default') && (
            <span className="rt-bell-dot" aria-hidden="true" />
          )}
        </button>
      </div>

      {/* Main Frosted Content Area */}
      <main className="rt-dash-main">
        <header className="rt-dash-top">
          <div>
            <h1>{activeMeta.title}</h1>
            <p>{activeMeta.subtitle}</p>
          </div>

          <div className="rt-dash-top-actions">
            {contacts.length === 0 && scripts.length === 0 && (
              <button
                type="button"
                onClick={handleLoadSamples}
                disabled={seedingSamples}
                className="rt-btn rt-btn-sm"
              >
                <DashSparkleIcon size={15} className="text-[#5b3df5]" />
                {seedingSamples ? 'Loading...' : 'Load sample data'}
              </button>
            )}

            <button
              type="button"
              onClick={() => navigateTo('numbers')}
              className={`rt-btn ${
                isZeroBalance
                  ? 'border-rose-300! bg-rose-50! text-rose-800!'
                  : isLowBalance
                    ? 'border-amber-300! bg-amber-50! text-amber-900!'
                    : ''
              }`}
              title="View prepaid wallet balance and owned phone numbers"
            >
              <DashWalletIcon size={16} className="text-[#5b3df5]" />
              <span className="font-mono tabular-nums">Balance {balanceDisplay}</span>
            </button>

            <button
              type="button"
              onClick={() => setAlertsOpen((o) => !o)}
              className="rt-bell-btn"
              aria-label="Notifications"
              aria-expanded={alertsOpen}
            >
              {notifPermission === 'granted' && notifEnabled ? (
                <DashBellRingIcon size={18} className="text-[#5b3df5]" />
              ) : notifPermission === 'denied' || (notifPermission === 'granted' && !notifEnabled) ? (
                <DashBellOffIcon size={18} />
              ) : (
                <DashBellIcon size={18} />
              )}
              {(unreadAlertCount > 0 || notifPermission === 'default') && (
                <span className="rt-bell-dot" aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              onClick={() => navigateTo('dialer')}
              className="rt-btn rt-btn-primary"
            >
              <DashDialerIcon size={16} />
              New call
            </button>

            <button
              type="button"
              onClick={handleSignOut}
              className="rt-btn rt-btn-sm"
              title={`Sign out (${user.email})`}
            >
              <DashSignOutIcon size={15} />
              Sign out
            </button>
          </div>
        </header>

        {/* System Status & Wallet Banners (All Preserved) */}
        <div className="space-y-4 mb-5">
          {viewingDifferentSubdomain &&
            workspace?.portalUrl &&
            /^https?:\/\//i.test(workspace.portalUrl) && (
            <div className="rt-card py-3.5! px-4! flex flex-wrap items-center justify-between gap-3 text-xs text-[#4e5478]">
              <div className="flex items-center gap-2">
                <DashGlobeIcon size={18} className="text-[#5b3df5] shrink-0" />
                <span>
                  You are signed in to your private portal <strong className="text-[#140f45]">{displayBrandName}</strong>. Your personal address is{' '}
                  <span className="font-mono font-semibold text-[#140f45]">{workspace.portalUrl}</span>.
                </span>
              </div>
              <a
                href={workspace.portalUrl}
                className="rt-btn rt-btn-primary rt-btn-sm no-underline"
              >
                Open My Subdomain
              </a>
            </div>
          )}

          {workspace && (!workspace.approved || workspace.approvalStatus !== 'approved') && (
            <div className="bg-amber-50/90 border border-amber-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-3">
                <DashAlertIcon size={20} className="text-amber-600 shrink-0 mt-0.5" />
                <div className="space-y-1 text-xs text-amber-950">
                  <p className="font-display font-bold text-sm text-amber-950">Workspace Approval Pending</p>
                  <p className="leading-relaxed text-amber-900/90">
                    Your workspace is awaiting approval before live calling, SMS, and phone number purchases are unlocked. Please contact{' '}
                    <a
                      href={`mailto:support@relaytones.com?subject=${encodeURIComponent(
                        `Workspace Approval Request - ${workspace.brandName || workspace.name}`,
                      )}&body=${encodeURIComponent(
                        `Hi Relaytone Support,\n\nPlease approve my workspace.\n\nWorkspace: ${workspace.brandName || workspace.name}\nAccount Email: ${user?.email || ''}\n\nThank you!`,
                      )}`}
                      className="font-semibold underline text-amber-950 hover:text-[#5b3df5]"
                    >
                      support@relaytones.com
                    </a>{' '}
                    to get approved. You can personalize your branding, subdomain, voices, and contacts in the meantime.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <a
                  href={`mailto:support@relaytones.com?subject=${encodeURIComponent(
                    `Workspace Approval Request - ${workspace.brandName || workspace.name}`,
                  )}&body=${encodeURIComponent(
                    `Hi Relaytone Support,\n\nPlease approve my workspace.\n\nWorkspace: ${workspace.brandName || workspace.name}\nAccount Email: ${user?.email || ''}\n\nThank you!`,
                  )}`}
                  className="rt-btn rt-btn-primary rt-btn-sm no-underline"
                >
                  Email Support
                </a>
                <button
                  type="button"
                  onClick={() => void fetchWorkspaceData()}
                  className="rt-btn rt-btn-sm"
                >
                  Check Status
                </button>
              </div>
            </div>
          )}

          {(isLowBalance || liveWalletAlert?.exhausted) && wallet && (
            <div
              className={`rounded-2xl border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                isZeroBalance || liveWalletAlert?.exhausted
                  ? 'bg-rose-50/95 border-rose-200 text-rose-950'
                  : 'bg-amber-50/95 border-amber-200 text-amber-950'
              }`}
            >
              <div className="flex items-start gap-3">
                <DashAlertIcon
                  size={20}
                  className={`shrink-0 mt-0.5 ${
                    isZeroBalance || liveWalletAlert?.exhausted ? 'text-rose-600' : 'text-amber-600'
                  }`}
                />
                <div className="space-y-0.5 text-xs">
                  <p className="font-display font-bold text-sm">
                    {liveWalletAlert?.exhausted && liveWalletAlert?.providerCallId
                      ? 'Call Ended Automatically — Prepaid Balance Reached $0.00'
                      : isZeroBalance
                        ? 'Prepaid Balance Exhausted ($0.00) — Calling, SMS & Number Purchases Paused'
                        : `Low Prepaid Balance Alert (${balanceDisplay} remaining)`}
                  </p>
                  <p className="opacity-90">
                    {isZeroBalance
                      ? 'Your account cannot spend more than its prepaid credit. Request a top-up so the administrator can add funds to your balance.'
                      : `Your balance has reached or dropped below the $${(lowBalanceThresholdCents / 100).toFixed(2)} alert threshold. Request a top-up soon to avoid mid-call cutoffs.`}
                  </p>
                  {wallet.topupRequested && (
                    <p className="font-medium pt-0.5">
                      Top-up request active for{' '}
                      <span className="font-mono tabular-nums font-bold">
                        ${((wallet.topupRequestedAmountCents || 2000) / 100).toFixed(2)}
                      </span>{' '}
                      — waiting for balance update.
                    </p>
                  )}
                  {quickTopupMessage && <p className="font-medium pt-0.5">{quickTopupMessage}</p>}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {!wallet.topupRequested && (
                  <button
                    type="button"
                    disabled={quickTopupSubmitting}
                    onClick={() => void handleQuickRequestTopup()}
                    className={`h-8 px-3.5 text-xs font-bold rounded-full transition-colors whitespace-nowrap cursor-pointer ${
                      isZeroBalance || liveWalletAlert?.exhausted
                        ? 'bg-rose-600 hover:bg-rose-700 text-white'
                        : 'bg-amber-600 hover:bg-amber-700 text-white'
                    }`}
                  >
                    {quickTopupSubmitting ? 'Sending...' : 'Request $20 Top-Up'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => navigateTo('numbers')}
                  className="rt-btn rt-btn-sm"
                >
                  Open Wallet
                </button>
              </div>
            </div>
          )}
        </div>

        {/* All 12 Workspace Screens */}
        <div className="space-y-5">
          {activeTab === 'home' && (
            <HomeDashboardPanel
              workspace={workspace}
              callLogs={callLogs}
              smsMessages={smsMessages}
              contacts={contacts}
              clonedVoices={clonedVoices}
              ownedNumbers={ownedNumbers}
              agents={agents}
              verification={businessVerification}
              balanceDisplay={balanceDisplay}
              taskInputRef={taskInputRef}
              onNavigate={navigateTo}
              onQuickCall={(phone, name) => {
                setPrefillCall({ phone, name });
                navigateTo('dialer');
              }}
              onQuickSms={(phone, name) => {
                setPrefillSms({ phone, name });
                navigateTo('sms');
              }}
            />
          )}

          {activeTab === 'dialer' && (
            <DialerPanel
              workspace={workspace}
              providerStatus={providerStatus}
              ownedNumbers={ownedNumbers}
              clonedVoices={clonedVoices}
              agents={agents}
              onSaveAgents={handleSaveAgentsList}
              agentSafety={agentSafety}
              initialAgentId={prefillAgentId}
              onClearInitialAgent={() => setPrefillAgentId('')}
              onSelectClonedVoice={handleSelectClonedVoice}
              contacts={contacts}
              callLogs={callLogs}
              scripts={scripts}
              prefillPhone={prefillCall.phone}
              prefillName={prefillCall.name}
              prefillContext={prefillCall.context || ''}
              onClearPrefill={() => setPrefillCall({ phone: '', name: '', context: '' })}
              lastCallStatus={lastCallStatus}
              acceptedIncomingCall={acceptedIncomingCall}
              onClearAcceptedIncoming={() => setAcceptedIncomingCall(null)}
              onSelectTelephonyProvider={handleSelectTelephonyProvider}
              switchingTelephony={switchingTelephony}
              onAutoSetupTelnyx={handleAutoSetupTelnyx}
              onAttachTelnyxOutboundProfile={handleAttachTelnyxOutboundProfile}
              settingUpTelnyx={settingUpTelnyx}
              getToken={getToken}
              onCreateCallLog={async () => {
                await fetchWorkspaceData();
                return crypto.randomUUID();
              }}
              onUpdateCallLog={async (callId, patch) => {
                const token = await getToken();
                await fetch(`/api/calls/${encodeURIComponent(callId)}/telemetry`, {
                  method: 'PATCH',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify(patch),
                }).catch(() => {});
                void fetchWorkspaceData();
              }}
            />
          )}

          {activeTab === 'sms' && (
            <SmsInboxPanel
              workspace={workspace}
              currentUserId={user.uid}
              providerStatus={providerStatus}
              ownedNumbers={ownedNumbers}
              rateCard={rateCard}
              contacts={contacts}
              messages={smsMessages.filter((m) => m.provider !== 'whatsapp')}
              prefillPhone={prefillSms.phone}
              prefillName={prefillSms.name}
              onClearPrefill={() => setPrefillSms({ phone: '', name: '' })}
              onSelectTelephonyProvider={handleSelectTelephonyProvider}
              switchingTelephony={switchingTelephony}
              getToken={getToken}
              onRefreshWorkspace={fetchWorkspaceData}
              onJumpToCall={(phone, name) => {
                setPrefillCall({ phone, name });
                navigateTo('dialer');
              }}
            />
          )}

          {activeTab === 'whatsapp' && (
            <WhatsAppPanel
              workspace={workspace}
              contacts={contacts}
              messages={smsMessages}
              agents={agents}
              clonedVoices={clonedVoices}
              safety={agentSafety}
              onSaveSafety={handleSaveSafetyConfig}
              getToken={getToken}
              onRefreshWorkspace={fetchWorkspaceData}
              onJumpToCall={(phone, name, context) => {
                setPrefillCall({ phone, name, context: context || '' });
                navigateTo('dialer');
              }}
            />
          )}

          {activeTab === 'analytics' && (
            <AnalyticsPanel
              callLogs={callLogs}
              smsMessages={smsMessages}
              agents={agents}
              usageLedger={usageLedger}
              onNavigate={navigateTo}
              onQuickCall={(phone, name) => {
                setPrefillCall({ phone, name });
                navigateTo('dialer');
              }}
            />
          )}

          {activeTab === 'agents' && (
            <AgentsPanel
              workspace={workspace}
              providerStatus={providerStatus}
              agents={agents}
              onSaveAgents={handleSaveAgentsList}
              safety={agentSafety}
              onSaveSafety={handleSaveSafetyConfig}
              campaigns={campaigns}
              onSaveCampaigns={handleSaveCampaignList}
              clonedVoices={clonedVoices}
              ownedNumbers={ownedNumbers}
              contacts={contacts}
              callLogs={callLogs}
              getToken={getToken}
              onStartTestCall={(phone, name, agentId) => {
                setPrefillCall({ phone, name });
                if (agentId) setPrefillAgentId(agentId);
                navigateTo('dialer');
              }}
              onSaveLeadToContacts={async (lead) => {
                try {
                  const token = await getToken();
                  const resp = await fetch('/api/contacts', {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      Authorization: `Bearer ${token}`,
                    },
                    body: JSON.stringify({
                      name: lead.name,
                      phone: lead.phone,
                      company: '',
                      notes: lead.notes || '',
                    }),
                  });
                  if (!resp.ok) return false;
                  await fetchWorkspaceData();
                  return true;
                } catch {
                  return false;
                }
              }}
            />
          )}

          {activeTab === 'voice' && (
            <VoiceStudioPanel
              isOwner={isOwner}
              workspace={workspace}
              wallet={wallet}
              rateCard={rateCard}
              providerStatus={providerStatus}
              clonedVoices={clonedVoices}
              scripts={scripts}
              getToken={getToken}
              onSaveVoiceProfile={async (patch) => {
                const token = await getToken();
                const resp = await fetch('/api/workspace/settings', {
                  method: 'PATCH',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify(patch),
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not update settings.');
                await fetchWorkspaceData();
              }}
              onSelectClonedVoice={handleSelectClonedVoice}
              onDeleteClonedVoice={handleDeleteClonedVoice}
              onCreateScript={async (sc) => {
                const token = await getToken();
                const resp = await fetch('/api/scripts', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify(sc),
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not create script.');
                await fetchWorkspaceData();
              }}
              onDeleteScript={async (scriptId) => {
                const token = await getToken();
                const resp = await fetch(`/api/scripts/${encodeURIComponent(scriptId)}`, {
                  method: 'DELETE',
                  headers: { Authorization: `Bearer ${token}` },
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not delete script.');
                await fetchWorkspaceData();
              }}
              onRefreshWorkspace={fetchWorkspaceData}
            />
          )}

          {activeTab === 'account' && (
            <AccountSettingsPanel
              user={user}
              workspace={workspace}
              isOwner={isOwner}
              notifPermission={notifPermission}
              notifEnabled={notifEnabled}
              onToggleBrowserNotif={handleHeaderBellClick}
              onNavigate={navigateTo}
              onSignOut={handleSignOut}
            />
          )}

          {activeTab === 'business' && (
            <BusinessSupportPanel
              workspace={workspace}
              userEmail={user.email}
              verification={businessVerification}
              onSaveVerification={handleSaveVerificationRecord}
              tickets={supportTickets}
              onSaveTickets={handleSaveSupportTickets}
            />
          )}

          {activeTab === 'numbers' && (
            <NumbersBalancePanel
              isOwner={isOwner}
              currentUserId={user.uid}
              workspace={workspace}
              providerStatus={providerStatus}
              ownedNumbers={ownedNumbers}
              callLogs={callLogs}
              smsMessages={smsMessages}
              carrierBalances={carrierBalances}
              wallet={wallet}
              usageLedger={usageLedger}
              notifications={notifications}
              rateCard={rateCard}
              allWallets={allWallets}
              allWorkspaceNumbers={allWorkspaceNumbers}
              onRefreshBalances={refreshCarrierBalances}
              onRefreshWorkspace={fetchWorkspaceData}
              getToken={getToken}
              onSelectActiveNumber={handleSelectActiveNumber}
              onReleaseNumber={handleReleaseNumber}
              onRequestTopup={handleRequestTopup}
              onMarkNotificationsRead={handleMarkNotificationsRead}
              onAdminTopup={handleAdminTopup}
              onAdminSetBalance={handleAdminSetBalance}
            />
          )}

          {activeTab === 'contacts' && (
            <ContactsPanel
              contacts={contacts}
              onCreateContact={async (payload) => {
                const token = await getToken();
                const resp = await fetch('/api/contacts', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify(payload),
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not save contact.');
                await fetchWorkspaceData();
              }}
              onDeleteContact={async (id) => {
                const token = await getToken();
                const resp = await fetch(`/api/contacts/${encodeURIComponent(id)}`, {
                  method: 'DELETE',
                  headers: { Authorization: `Bearer ${token}` },
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not delete contact.');
                await fetchWorkspaceData();
              }}
              onCallContact={(phone, name) => {
                setPrefillCall({ phone, name });
                navigateTo('dialer');
              }}
              onSmsContact={(phone, name) => {
                setPrefillSms({ phone, name });
                navigateTo('sms');
              }}
            />
          )}

          {activeTab === 'branding' && (
            <BrandingSettingsPanel
              isOwner={isOwner}
              workspace={workspace}
              getToken={getToken}
              onSaved={fetchWorkspaceData}
            />
          )}

          {activeTab === 'staff' && (
            <StaffPanel
              isOwner={isOwner}
              currentUid={user.uid}
              members={members}
              invites={invites}
              onInviteStaff={async (email, name) => {
                const token = await getToken();
                const resp = await fetch('/api/staff/invite', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify({ email, name }),
                });
                const data = await readJsonResponse<{ invite?: StaffInvite; error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not create invite.');
                await fetchWorkspaceData();
                return { token: data.invite?.token };
              }}
              onRevokeInvite={async (inviteId) => {
                const token = await getToken();
                const resp = await fetch(`/api/staff/invites/${encodeURIComponent(inviteId)}/revoke`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${token}` },
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not revoke invite.');
                await fetchWorkspaceData();
              }}
              onToggleMemberActive={async (memberId, active) => {
                const token = await getToken();
                const resp = await fetch(`/api/staff/members/${encodeURIComponent(memberId)}/active`, {
                  method: 'PATCH',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify({ active }),
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not update member.');
                await fetchWorkspaceData();
              }}
            />
          )}

          {activeTab === 'stack' && (
            <StackCostPanel
              providerStatus={providerStatus}
              callLogs={callLogs}
              smsMessages={smsMessages}
              rateCard={rateCard}
              onSelectTelephonyProvider={handleSelectTelephonyProvider}
              switchingTelephony={switchingTelephony}
              onAutoSetupTelnyx={handleAutoSetupTelnyx}
              onAttachTelnyxOutboundProfile={handleAttachTelnyxOutboundProfile}
              onVerifySignalWire={handleVerifySignalWire}
              onVerifyRvc={handleVerifyRvc}
              onVerifyDeepgram={handleVerifyDeepgram}
              settingUpTelnyx={settingUpTelnyx}
            />
          )}
        </div>
      </main>

      {/* Mobile Fixed 5-Tab Bottom Navigation Bar */}
      <nav className="rt-tabbar" aria-label="Quick navigation">
        {mobileTabItems.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => navigateTo(item.id)}
              className={active ? 'on' : ''}
              aria-current={active ? 'page' : undefined}
            >
              <Icon size={20} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Floating Notifications Popover */}
      {alertsOpen && (
        <>
          <div
            aria-hidden="true"
            onClick={() => setAlertsOpen(false)}
            className="fixed inset-0 z-40"
          />
          <div
            role="dialog"
            aria-label="Notifications"
            className="rt-alerts-popover"
          >
            <div className="flex items-center justify-between gap-2 mb-3">
              <h2 className="font-display text-sm font-extrabold text-[#140f45] m-0">
                Notifications
              </h2>
              <button
                type="button"
                onClick={() => setAlertsOpen(false)}
                className="p-1 text-[#62678a] hover:text-[#140f45] cursor-pointer"
                aria-label="Close notifications"
              >
                <DashCloseIcon size={16} />
              </button>
            </div>

            <div className="rt-row rt-row-first">
              <span className="rt-row-who">
                <b>Browser push alerts</b>
                <small>
                  {notifPermission === 'granted' && notifEnabled
                    ? 'Active for calls & texts'
                    : notifPermission === 'denied'
                      ? 'Blocked in browser settings'
                      : 'Click to turn on desktop alerts'}
                </small>
              </span>
              <button
                type="button"
                onClick={handleHeaderBellClick}
                className={`rt-btn rt-btn-sm ${
                  notifPermission === 'granted' && notifEnabled ? 'rt-btn-lime' : ''
                }`}
              >
                {notifPermission === 'granted' && notifEnabled ? 'On' : 'Enable'}
              </button>
            </div>

            <div className="max-h-60 overflow-y-auto my-1">
              {notifications.length === 0 ? (
                <p className="text-xs text-[#62678a] py-3">
                  You&apos;re all caught up. Wallet alerts and incoming activity will appear here.
                </p>
              ) : (
                notifications.slice(0, 6).map((note) => (
                  <div key={note.id} className="rt-row">
                    <span className="rt-row-who">
                      <b className={!note.read ? 'text-[#5b3df5]' : ''}>{note.title}</b>
                      <small>{note.message}</small>
                    </span>
                  </div>
                ))
              )}
            </div>

            <div className="pt-2 flex items-center justify-between gap-2 border-t border-[#e8e9f1]">
              {unreadAlertCount > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    void handleMarkNotificationsRead();
                    setAlertsOpen(false);
                  }}
                  className="rt-btn rt-btn-sm"
                >
                  Mark all read
                </button>
              ) : (
                <span className="text-[11px] text-[#62678a]">All read</span>
              )}
              <button
                type="button"
                onClick={() => navigateTo('numbers')}
                className="rt-btn rt-btn-sm"
              >
                Wallet alerts
              </button>
            </div>
          </div>
        </>
      )}

      {/* Incoming Call Modal (100% Preserved Logic + Duotone Icons) */}
      {incomingCall && (
        <div className="fixed inset-0 z-50 bg-[#140f45]/35 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md glass-auth-card rounded-[24px] p-6 space-y-5">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-3.5">
                <div className="w-12 h-12 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 flex items-center justify-center animate-pulse shrink-0">
                  <DashIncomingIcon size={24} />
                </div>
                <div>
                  <span className="text-xs font-bold uppercase tracking-wider text-emerald-700">
                    {incomingCall.channel === 'whatsapp'
                      ? 'Incoming WhatsApp Call · Ringing'
                      : 'Incoming Call · Ringing'}
                  </span>
                  <h3 className="font-display text-lg font-extrabold text-[#140f45] mt-0.5">
                    {incomingCall.contactName || incomingCall.fromPhone}
                  </h3>
                  <p className="text-sm font-mono tabular-nums text-[#4e5478]">
                    {incomingCall.fromPhone}
                  </p>
                </div>
              </div>
              <span
                className={`text-xs font-semibold px-2.5 py-1 rounded-lg border ${
                  incomingCall.channel === 'whatsapp'
                    ? 'text-emerald-800 bg-emerald-50 border-emerald-200'
                    : 'text-[#4e5478] bg-[#f5f6fb] border-[#140f45]/10'
                }`}
              >
                {incomingCall.channel === 'whatsapp'
                  ? 'WhatsApp Voice'
                  : formatCallServerLabel(incomingCall.provider)}
              </span>
            </div>

            <div className="text-xs text-[#4e5478] bg-[#f7f8fc] border border-[#140f45]/10 rounded-xl px-3.5 py-2.5">
              {incomingCall.channel === 'whatsapp' ? 'WhatsApp line: ' : 'Calling line: '}
              <span className="font-mono font-semibold text-[#140f45]">
                {incomingCall.toPhone || activeLineDisplay}
              </span>{' '}
              · Answer to talk in{' '}
              <strong className="text-[#140f45]">{workspace?.voiceName || 'My Voice'}</strong>.
            </div>

            {incomingError && (
              <div className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-xl px-3.5 py-2.5 leading-relaxed">
                {incomingError}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={handleDeclineIncoming}
                className="h-11 px-4 inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-full transition-colors cursor-pointer"
              >
                <DashHangupIcon size={18} />
                Decline
              </button>
              <button
                type="button"
                disabled={answeringIncoming}
                onClick={handleAnswerIncoming}
                className="h-11 px-4 inline-flex items-center justify-center gap-2 text-sm font-bold text-[#140f45] bg-[#c9ff5c] hover:bg-[#befa4b] border border-[#140f45]/12 disabled:opacity-60 rounded-full transition-colors cursor-pointer"
              >
                <DashDialerIcon size={18} />
                {answeringIncoming ? 'Answering...' : 'Answer'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Browser Notification Permission Prompt & Status Toast */}
      {!incomingCall && ((showNotifPrompt && notifPermission === 'default') || notifFeedback) && (
        <div className="fixed bottom-20 md:bottom-5 right-5 z-40 flex flex-col items-end gap-2.5 w-[calc(100vw-2.5rem)] max-w-sm pointer-events-none">
          {notifFeedback && (
            <div
              role="status"
              aria-live="polite"
              className="pointer-events-auto w-full bg-[#140f45] text-white rounded-2xl shadow-xl px-4 py-3 text-xs flex items-start gap-2.5"
            >
              <DashBellIcon size={17} className="text-[#c9ff5c] shrink-0 mt-0.5" />
              <span className="leading-relaxed flex-1">{notifFeedback}</span>
              <button
                type="button"
                onClick={() => setNotifFeedback('')}
                className="text-white/60 hover:text-white shrink-0 cursor-pointer"
                aria-label="Close message"
              >
                <DashCloseIcon size={15} />
              </button>
            </div>
          )}

          {showNotifPrompt && notifPermission === 'default' && (
            <div
              role="dialog"
              aria-live="polite"
              aria-label="Enable browser notifications"
              className="pointer-events-auto w-full glass-auth-card rounded-2xl p-4 space-y-3"
            >
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 bg-[#f1eefe] text-[#5b3df5]">
                  <DashBellIcon size={20} />
                </div>
                <div className="flex-1 min-w-0 space-y-1">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="font-display text-sm font-bold text-[#140f45]">Enable Notifications</h3>
                    <button
                      type="button"
                      onClick={handleDismissNotifPrompt}
                      className="text-[#7c82a8] hover:text-[#140f45] p-0.5 rounded-md transition-colors cursor-pointer"
                      aria-label="Dismiss notification prompt"
                    >
                      <DashCloseIcon size={16} />
                    </button>
                  </div>
                  <p className="text-xs text-[#4e5478] leading-relaxed">
                    Get instant browser alerts for incoming calls, new SMS messages, and low-balance warnings even when this tab is in the background.
                  </p>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleDismissNotifPrompt}
                  className="rt-btn rt-btn-sm"
                >
                  Not now
                </button>
                <button
                  type="button"
                  disabled={requestingNotif}
                  onClick={() => void handleEnableBrowserNotifications()}
                  className="rt-btn rt-btn-primary rt-btn-sm"
                >
                  {requestingNotif ? 'Requesting...' : 'Allow Notifications'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
