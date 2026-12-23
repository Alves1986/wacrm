'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { toast } from 'sonner';
import {
  Eye,
  EyeOff,
  Copy,
  CheckCircle2,
  XCircle,
  Loader2,
  ExternalLink,
  Zap,
  AlertTriangle,
  RotateCcw,
  Plus,
  QrCode,
} from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Switch } from '@/components/ui/switch';
import { SettingsPanelHead } from './settings-panel-head';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from '@/components/ui/accordion';
import type { WhatsAppConfig as WhatsAppConfigType } from '@/types';

const MASKED_TOKEN = '••••••••••••••••';
// Only columns the authenticated role may SELECT (migration 074):
// provider/gateway_url/gateway_session_id are readable, the secret
// columns (access_token, verify_token, gateway_api_key,
// gateway_webhook_secret) are server-only — their presence comes
// back as has_* booleans from GET /api/whatsapp/config.
const CONFIG_COLUMNS =
  'id, user_id, provider, phone_number_id, waba_id, gateway_url, gateway_session_id, status, connected_at, registered_at, subscribed_apps_at, last_registration_error, mirror_inbound_media';

type ConnectionStatus = 'connected' | 'disconnected' | 'unknown';
type ResetReason = 'token_corrupted' | 'meta_api_error' | null;

// Meta ids are decimal digit strings — mirrors the server-side check in
// POST /api/whatsapp/config so the obvious paste mistakes get a named
// field before a round-trip.
const META_ID_RE = /^\d+$/;

// `meta` object the config route attaches to every failed Meta call
// (issue #505): what a user quotes to Meta support.
type MetaErrorMeta = {
  code: number | null;
  subcode: number | null;
  fbtrace_id: string | null;
  step: string;
  field?: string | null;
  message?: string | null;
};
type MetaFailure = { message: string; meta: MetaErrorMeta | null };
type WabaSubscription = {
  checked: boolean;
  subscribed: boolean | null;
  app_id_match: boolean | null;
  error?: string;
};

export function WhatsAppConfig() {
  const t = useTranslations('Settings.whatsapp');
  const supabase = createClient();
  // After multi-user, whatsapp_config is one-row-per-account, not
  // one-row-per-user. We pull `accountId` straight off the auth
  // context and key every read off it — so a teammate who just
  // joined an account sees the inviter's saved config without
  // having to re-enter anything.
  const {
    user,
    accountId,
    loading: authLoading,
    profileLoading,
    canEditSettings,
  } = useAuth();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [config, setConfig] = useState<WhatsAppConfigType | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('unknown');
  const [resetReason, setResetReason] = useState<ResetReason>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
  // Structured details of the last failed Meta call (health check or
  // save) — rendered as small muted text under the actionable message.
  const [statusMeta, setStatusMeta] = useState<MetaErrorMeta | null>(null);
  const [saveFailure, setSaveFailure] = useState<MetaFailure | null>(null);
  const [wabaSubscription, setWabaSubscription] = useState<WabaSubscription | null>(null);
  // Guards against re-hydrating the form when the load effect below
  // re-runs for reasons unrelated to actually switching accounts —
  // e.g. Supabase's onAuthStateChange fires a token refresh (new
  // `user` object, profileLoading flips true/false) when the browser
  // tab regains focus. Without this, that churn calls fetchConfig()
  // again and overwrites whatever the user typed but hadn't saved yet.
  const loadedAccountIdRef = useRef<string | null>(null);

  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [wabaId, setWabaId] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [verifyToken, setVerifyToken] = useState('');
  const [pin, setPin] = useState('');
  const [tokenEdited, setTokenEdited] = useState(false);
  const [verifyEdited, setVerifyEdited] = useState(false);
  const [hasVerifyToken, setHasVerifyToken] = useState(false);

  // Provider selection (migration 027): 'meta' = official Cloud
  // API, 'wa_akg' = QR/Baileys through an external WA-AKG gateway.
  const [provider, setProvider] = useState<'meta' | 'wa_akg'>('meta');
  const [gatewayUrl, setGatewayUrl] = useState('');
  const [gatewaySessionId, setGatewaySessionId] = useState('');
  const [gatewayApiKey, setGatewayApiKey] = useState('');
  const [gatewayKeyEdited, setGatewayKeyEdited] = useState(false);
  const [showGatewayKey, setShowGatewayKey] = useState(false);
  const [gatewayWebhookSecret, setGatewayWebhookSecret] = useState('');
  const [gatewaySecretEdited, setGatewaySecretEdited] = useState(false);
  const [showGatewaySecret, setShowGatewaySecret] = useState(false);
  const [hasSavedGatewayKey, setHasSavedGatewayKey] = useState(false);
  const [hasSavedGatewaySecret, setHasSavedGatewaySecret] = useState(false);
  const [testingGateway, setTestingGateway] = useState(false);
  const [gatewayTestMessage, setGatewayTestMessage] = useState<string | null>(null);
  // "Create new session" QR pairing modal. Phases: naming ->
  // creating -> pairing (polling QR/status) -> timeout/error.
  // Connected closes the modal and fills the Session ID field;
  // saving stays a deliberate click (it registers the webhook).
  type PairingPhase = 'naming' | 'creating' | 'pairing' | 'timeout' | 'error';
  const [pairingOpen, setPairingOpen] = useState(false);
  const [pairingPhase, setPairingPhase] = useState<PairingPhase>('naming');
  const [pairingName, setPairingName] = useState('');
  const [pairingSessionId, setPairingSessionId] = useState<string | null>(null);
  const [pairingQr, setPairingQr] = useState<string | null>(null);
  const [pairingMessage, setPairingMessage] = useState<string | null>(null);
  const pairingDeadlineRef = useRef<number>(0);

  // Inbound-media mirror (issue #466). Unlike everything else on this
  // page it is NOT part of handleSave: that path insists on re-entering
  // the access token so it can re-verify with Meta, which is a silly
  // toll to pay for flipping a boolean. The switch writes straight to
  // the row instead — RLS (migration 017) restricts whatsapp_config
  // UPDATE to admins, hence the canEditSettings gate below; without it
  // a viewer's toggle would match zero rows and appear to work.
  const [mirrorMedia, setMirrorMedia] = useState(true);
  const [savingMirror, setSavingMirror] = useState(false);

  // True once /register has succeeded on Meta's side (timestamp set
  // in the row). When false, the saved config is metadata-only and
  // Meta will silently drop every inbound event — that's the
  // multi-number bug that prompted this work.
  const isRegistered = Boolean(config?.registered_at);
  const lastRegistrationError = config?.last_registration_error ?? null;

  const [verifyingRegistration, setVerifyingRegistration] = useState(false);
  type RegistrationProbe = {
    live: boolean;
    checks: Record<string, boolean | null>;
    errors?: string[];
    last_registration_error?: string | null;
    registered_at?: string | null;
    subscribed_apps_at?: string | null;
  };
  const [registrationProbe, setRegistrationProbe] =
    useState<RegistrationProbe | null>(null);

  const webhookUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/api/whatsapp/webhook`
      : '';

  const fetchConfig = useCallback(async (acctId: string) => {
    setLoading(true);
    try {
      // Load form values from Supabase (shows what's in DB).
      // Switched from `user_id` (which would only match the row's
      // original author) to `account_id` so every member of the
      // account sees the same saved configuration. UNIQUE(account_id)
      // on the table guarantees the .maybeSingle() return type
      // remains accurate.
      const { data, error } = await supabase
        .from('whatsapp_config')
        .select(CONFIG_COLUMNS)
        .eq('account_id', acctId)
        .maybeSingle();

      if (error) {
        console.error('Failed to load config row:', error);
      }

      if (data) {
        setConfig(data);
        setProvider(data.provider === 'wa_akg' ? 'wa_akg' : 'meta');
        setPhoneNumberId(data.phone_number_id || '');
        setWabaId(data.waba_id || '');
        setGatewayUrl(data.gateway_url || '');
        setGatewaySessionId(data.gateway_session_id || '');
        setGatewayKeyEdited(false);
        setGatewaySecretEdited(false);
        setGatewayTestMessage(null);
        setAccessToken(data.phone_number_id ? MASKED_TOKEN : '');
        setVerifyEdited(false);
        setPin('');
        setTokenEdited(false);
        // Undefined on a row read before migration 041 — treat that as
        // on, matching the webhook's own default.
        setMirrorMedia(data.mirror_inbound_media !== false);
      } else {
        setConfig(null);
        setProvider('meta');
        setGatewayUrl('');
        setGatewaySessionId('');
        setGatewayApiKey('');
        setGatewayKeyEdited(false);
        setGatewayWebhookSecret('');
        setGatewaySecretEdited(false);
        setHasSavedGatewayKey(false);
        setHasSavedGatewaySecret(false);
        setGatewayTestMessage(null);
        setPhoneNumberId('');
        setWabaId('');
        setAccessToken('');
        setVerifyToken('');
        setHasVerifyToken(false);
        setPin('');
        setTokenEdited(false);
        setVerifyEdited(false);
        setMirrorMedia(true);
      }
      // Clear any stale probe result when reloading the row.
      setRegistrationProbe(null);

      // Then verify health via the API (decrypts token + pings Meta)
      if (data) {
        try {
          const res = await fetch('/api/whatsapp/config', { method: 'GET' });
          const payload = await res.json();
          const verifySaved = payload.has_verify_token === true;
          setHasVerifyToken(verifySaved);
          setVerifyToken(verifySaved ? MASKED_TOKEN : '');
          // Gateway secrets never come back — only whether they
          // exist, shown as a masked placeholder.
          const gatewayKeySaved = payload.has_gateway_api_key === true;
          const gatewaySecretSaved = payload.has_gateway_webhook_secret === true;
          setHasSavedGatewayKey(gatewayKeySaved);
          setHasSavedGatewaySecret(gatewaySecretSaved);
          setGatewayApiKey(gatewayKeySaved ? MASKED_TOKEN : '');
          setGatewayWebhookSecret(gatewaySecretSaved ? MASKED_TOKEN : '');

          if (payload.connected) {
            setConnectionStatus('connected');
            setResetReason(null);
            setStatusMessage(payload.provider === 'wa_akg' ? payload.message || '' : '');
            setStatusMeta(null);
            setWabaSubscription(payload.waba_subscription ?? null);
          } else {
            setConnectionStatus('disconnected');
            setResetReason(payload.needs_reset ? 'token_corrupted' : payload.reason === 'meta_api_error' ? 'meta_api_error' : null);
            setStatusMessage(payload.message || '');
            setStatusMeta(payload.meta ?? null);
            setWabaSubscription(null);
          }
        } catch (err) {
          console.error('Health check failed:', err);
          setConnectionStatus('disconnected');
        }
      } else {
        setConnectionStatus('disconnected');
        setResetReason(null);
        setStatusMessage('');
        setStatusMeta(null);
        setWabaSubscription(null);
      }
    } catch (err) {
      console.error('fetchConfig error:', err);
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [supabase, t]);

  useEffect(() => {
    // Need both the auth session (`!authLoading`) AND the profile
    // (`!profileLoading`, which carries `accountId`). Without the
    // second guard, the effect would fire with `accountId === null`
    // for the first render window and bail without ever retrying
    // once the profile arrives.
    if (authLoading || profileLoading) return;
    if (!user || !accountId) {
      loadedAccountIdRef.current = null;
      setLoading(false);
      return;
    }
    if (loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    fetchConfig(accountId);
  }, [authLoading, profileLoading, user?.id, accountId, fetchConfig]);

  async function handleToggleMirrorMedia(next: boolean) {
    if (!config || !accountId || savingMirror) return;
    // Optimistic — the switch should feel instant; a failure rolls it
    // back rather than leaving the UI ahead of the row.
    const previous = mirrorMedia;
    setMirrorMedia(next);
    setSavingMirror(true);
    try {
      const { error } = await supabase
        .from('whatsapp_config')
        .update({ mirror_inbound_media: next })
        .eq('account_id', accountId);
      if (error) throw new Error(error.message);
      setConfig({ ...config, mirror_inbound_media: next });
    } catch (error) {
      console.error('Failed to update media retention setting:', error);
      setMirrorMedia(previous);
      toast.error(t('mirrorInboundSaveFailed'));
    } finally {
      setSavingMirror(false);
    }
  }

  async function handleSave() {
    if (provider === 'wa_akg') {
      return handleSaveGateway();
    }
    if (!phoneNumberId.trim()) {
      toast.error(t('phoneNumberIdRequired'));
      return;
    }
    if (!META_ID_RE.test(phoneNumberId.trim())) {
      toast.error(t('phoneNumberIdNotNumeric'));
      return;
    }
    if (wabaId.trim() && !META_ID_RE.test(wabaId.trim())) {
      toast.error(t('wabaIdNotNumeric'));
      return;
    }
    if (!config && (!accessToken.trim() || !tokenEdited)) {
      toast.error(t('accessTokenRequired'));
      return;
    }

    try {
      setSaving(true);

      // Always POST through the API — it verifies with Meta and encrypts
      // the access_token server-side with ENCRYPTION_KEY. Skipping this
      // and writing direct to Supabase stores the token in plaintext,
      // which then fails decryption on every subsequent health check.
      const payload: Record<string, unknown> = {
        provider: 'meta',
        phone_number_id: phoneNumberId.trim(),
        waba_id: wabaId.trim() || null,
        // Only sent when the user actually typed one. Left out otherwise
        // (undefined is dropped from the JSON body) so the server keeps the
        // stored token instead of nulling it — see resolveVerifyTokenForSave.
        ...(verifyEdited &&
        verifyToken.trim() &&
        verifyToken.trim() !== MASKED_TOKEN
          ? { verify_token: verifyToken.trim() }
          : {}),
        // Optional — only sent when the user filled it in. The server
        // requires it on first save or when changing numbers; for a
        // simple token rotation, leaving it blank skips re-register.
        pin: pin.trim() || null,
      };

      if (tokenEdited && accessToken !== MASKED_TOKEN && accessToken.trim()) {
        payload.access_token = accessToken.trim();
      } else if (config) {
        // Existing config — reuse stored encrypted token by decrypting on the
        // server. But our POST handler requires an access_token to verify
        // with Meta. If the user didn't change the token, we need to signal
        // that. Simplest: require token re-entry if they're updating.
        toast.error(t('reenterAccessToken'));
        setSaving(false);
        return;
      }

      const res = await fetch('/api/whatsapp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json();

      if (!res.ok) {
        // The route names the failing step and which field to check
        // (issue #505). Keep the details on screen — a toast is too
        // short-lived to copy a trace id out of.
        setSaveFailure({
          message: data.error || t('saveFailed'),
          meta: data.meta ?? null,
        });
        toast.error(data.error || t('saveFailed'), { duration: 10000 });
        setSaving(false);
        return;
      }
      setSaveFailure(null);

      // The route now returns a structured outcome:
      //   * registered=true   → number is live, events will flow
      //   * registered=false  → credentials saved but /register
      //                         failed; UI shows the specific error
      //                         and a retry path. registration_error
      //                         is human-readable from Meta.
      if (data.registered === false && data.registration_error) {
        setSaveFailure({
          message: t('savedButRegistrationFailed', { error: data.registration_error }),
          meta: data.meta ?? null,
        });
        toast.error(
          t('savedButRegistrationFailed', { error: data.registration_error }),
          { duration: 12000 },
        );
      } else if (data.registration_skipped) {
        // Credentials saved + verified, but /register was skipped
        // because no PIN was supplied (e.g. a Meta test number).
        // Don't claim the number is "Live" — point at the
        // Registration status banner instead.
        toast.success(
          t('savedRegistrationSkipped'),
          { duration: 10000 },
        );
        setPin('');
      } else {
        toast.success(
          data.phone_info?.verified_name
            ? t('liveWithName', { name: data.phone_info.verified_name })
            : t('connectedGeneric'),
        );
        // Clear the PIN so subsequent saves don't accidentally
        // re-register (which would void the active subscription if
        // the PIN became stale).
        setPin('');
      }

      if (accountId) await fetchConfig(accountId);
    } catch (err) {
      console.error('Save error:', err);
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }


  async function handleSaveGateway() {
    if (!gatewayUrl.trim()) {
      toast.error(t('gatewayUrlRequired'));
      return;
    }
    if (!gatewaySessionId.trim()) {
      toast.error(t('gatewaySessionIdRequired'));
      return;
    }
    if (!hasSavedGatewayKey && (!gatewayKeyEdited || !gatewayApiKey.trim())) {
      toast.error(t('gatewayApiKeyRequired'));
      return;
    }

    try {
      setSaving(true);
      const payload: Record<string, unknown> = {
        provider: 'wa_akg',
        gateway_url: gatewayUrl.trim(),
        gateway_session_id: gatewaySessionId.trim(),
      };
      // Only send secrets the user actually typed; omitting them
      // keeps the stored (encrypted) values server-side.
      if (gatewayKeyEdited && gatewayApiKey !== MASKED_TOKEN && gatewayApiKey.trim()) {
        payload.gateway_api_key = gatewayApiKey.trim();
      }
      if (gatewaySecretEdited && gatewayWebhookSecret !== MASKED_TOKEN && gatewayWebhookSecret.trim()) {
        payload.gateway_webhook_secret = gatewayWebhookSecret.trim();
      }

      const res = await fetch('/api/whatsapp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();

      if (!res.ok) {
        toast.error(data.error || t('saveFailed'));
        return;
      }

      const combinedMessage = [data.message, data.webhook_message]
        .filter(Boolean)
        .join(' ');
      if (data.webhook_registered === false) {
        // Config saved, but incoming messages won't flow until the
        // webhook registration succeeds — say so plainly.
        toast.error(
          t('gatewaySaveWebhookFailed', { message: data.webhook_message || t('unknownError') }),
          { duration: 14000 },
        );
      } else if (data.connected) {
        toast.success(combinedMessage || t('gatewayConnectedWebhook'));
      } else {
        toast.warning(combinedMessage || t('gatewaySavedNotConnected'), {
          duration: 10000,
        });
      }
      if (accountId) await fetchConfig(accountId);
      // After the reload (which clears it), keep the outcome visible.
      setGatewayTestMessage(combinedMessage || null);
    } catch (err) {
      console.error('Save gateway error:', err);
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  async function handleTestGateway() {
    try {
      setTestingGateway(true);
      setGatewayTestMessage(null);
      const payload: Record<string, unknown> = {
        gateway_url: gatewayUrl.trim() || undefined,
        gateway_session_id: gatewaySessionId.trim() || undefined,
      };
      if (gatewayKeyEdited && gatewayApiKey !== MASKED_TOKEN && gatewayApiKey.trim()) {
        payload.gateway_api_key = gatewayApiKey.trim();
      }
      const res = await fetch('/api/whatsapp/gateway/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        setGatewayTestMessage(data.error || t('gatewayTestFailed'));
        toast.error(data.error || t('gatewayTestFailed'));
        return;
      }
      const combinedMessage = [data.message, data.webhook_message]
        .filter(Boolean)
        .join(' ');
      setGatewayTestMessage(combinedMessage || null);
      // The probe is the source of truth for QR status — the
      // gateway does not reliably push connection.update.
      setConnectionStatus(data.connected ? 'connected' : 'disconnected');
      if (data.connected && data.webhook_registered !== false) {
        toast.success(combinedMessage || t('gatewaySessionConnectedToast'));
      } else if (data.connected) {
        toast.warning(combinedMessage, { duration: 12000 });
      } else {
        toast.warning(data.message || t('gatewayNotConnected'), {
          duration: 10000,
        });
      }
    } catch (err) {
      console.error('Gateway test error:', err);
      setGatewayTestMessage(t('gatewayTestFailedNetwork'));
      toast.error(t('gatewayTestFailedNetwork'));
    } finally {
      setTestingGateway(false);
    }
  }

  function gatewayAccessPayload(): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      gateway_url: gatewayUrl.trim() || undefined,
    };
    if (gatewayKeyEdited && gatewayApiKey !== MASKED_TOKEN && gatewayApiKey.trim()) {
      payload.gateway_api_key = gatewayApiKey.trim();
    }
    return payload;
  }

  function openPairingModal() {
    if (!gatewayUrl.trim()) {
      toast.error(t('fillGatewayUrlFirst'));
      return;
    }
    if (!hasSavedGatewayKey && (!gatewayKeyEdited || !gatewayApiKey.trim())) {
      toast.error(t('fillGatewayKeyFirst'));
      return;
    }
    setPairingName('');
    setPairingSessionId(null);
    setPairingQr(null);
    setPairingMessage(null);
    setPairingPhase('naming');
    setPairingOpen(true);
  }

  async function handleCreateSession() {
    const name = pairingName.trim();
    if (!name) {
      toast.error(t('sessionNameRequired'));
      return;
    }
    try {
      setPairingPhase('creating');
      setPairingMessage(null);
      const res = await fetch('/api/whatsapp/gateway/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, ...gatewayAccessPayload() }),
      });
      const data = await res.json();
      if (!res.ok || !data.session_id) {
        // Creation may have succeeded while start failed — keep the
        // id so polling/retry can still pick the session up.
        if (data.session_id) {
          setPairingSessionId(data.session_id);
          setPairingPhase('error');
          setPairingMessage(data.error || t('couldNotStartSession'));
          return;
        }
        setPairingPhase('error');
        setPairingMessage(data.error || t('couldNotCreateSession'));
        return;
      }
      setPairingSessionId(data.session_id);
      setPairingQr(null);
      pairingDeadlineRef.current = Date.now() + 3 * 60 * 1000;
      setPairingPhase('pairing');
      setPairingMessage(t('waitingQr'));
    } catch (err) {
      console.error('Create session error:', err);
      setPairingPhase('error');
      setPairingMessage(t('couldNotCreateSessionNetwork'));
    }
  }

  async function handlePairingRetry() {
    if (!pairingSessionId) {
      setPairingPhase('naming');
      return;
    }
    try {
      setPairingMessage(t('restartingSession'));
      await fetch(
        `/api/whatsapp/gateway/sessions/${encodeURIComponent(pairingSessionId)}/action`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'start', ...gatewayAccessPayload() }),
        },
      );
    } catch {
      // Polling below surfaces the real state either way.
    }
    setPairingQr(null);
    pairingDeadlineRef.current = Date.now() + 3 * 60 * 1000;
    setPairingPhase('pairing');
  }

  function closePairingModal() {
    // Cancel: park the socket so an unpaired session does not sit
    // reconnecting on the gateway. Nothing is saved in wacrm; the
    // session row stays on the gateway (STOPPED) and can be
    // reused/removed in the WA-AKG panel.
    if (pairingSessionId && pairingPhase !== 'naming') {
      void fetch(
        `/api/whatsapp/gateway/sessions/${encodeURIComponent(pairingSessionId)}/action`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'stop', ...gatewayAccessPayload() }),
        },
      ).catch(() => {});
    }
    setPairingOpen(false);
  }

  // Poll QR/status while pairing. The QR rotates on the gateway,
  // so every answer replaces the image; CONNECTED finishes.
  useEffect(() => {
    if (!pairingOpen || pairingPhase !== 'pairing' || !pairingSessionId) return;
    let cancelled = false;
    const poll = async () => {
      if (Date.now() > pairingDeadlineRef.current) {
        if (!cancelled) {
          setPairingPhase('timeout');
          setPairingMessage(t('pairingTimeout'));
        }
        return;
      }
      try {
        const res = await fetch(
          `/api/whatsapp/gateway/sessions/${encodeURIComponent(pairingSessionId)}/qr`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(gatewayAccessPayload()),
          },
        );
        const data = await res.json();
        if (cancelled) return;
        if (data.status === 'connected') {
          setGatewaySessionId(pairingSessionId);
          setPairingOpen(false);
          toast.success(t('sessionConnectedSave', { sessionId: pairingSessionId }), {
            duration: 12000,
          });
          return;
        }
        if (data.status === 'qr' && data.qr_base64) {
          setPairingQr(data.qr_base64);
          setPairingMessage(t('scanQr'));
        } else if (data.status === 'error') {
          setPairingPhase('error');
          setPairingMessage(data.message || t('gatewayReportedError'));
        } else {
          setPairingMessage(data.message || t('waitingQrShort'));
        }
      } catch {
        if (!cancelled) {
          setPairingMessage(t('pairingHiccup'));
        }
      }
    };
    void poll();
    const timer = setInterval(poll, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // gatewayAccessPayload reads form state that is stable while
    // the modal is open; re-running on every keystroke is noise.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairingOpen, pairingPhase, pairingSessionId]);

  async function handleTestConnection() {
    try {
      setTesting(true);
      const res = await fetch('/api/whatsapp/config', { method: 'GET' });
      const payload = await res.json();

      if (payload.connected) {
        setConnectionStatus('connected');
        setResetReason(null);
        setStatusMessage('');
        setStatusMeta(null);
        setWabaSubscription(payload.waba_subscription ?? null);
        toast.success(
          payload.phone_info?.verified_name
            ? t('connectedTo', { name: payload.phone_info.verified_name })
            : t('apiConnectionOk')
        );
      } else {
        setConnectionStatus('disconnected');
        setResetReason(payload.needs_reset ? 'token_corrupted' : payload.reason === 'meta_api_error' ? 'meta_api_error' : null);
        setStatusMessage(payload.message || '');
        setStatusMeta(payload.meta ?? null);
        setWabaSubscription(null);
        toast.error(payload.message || t('apiConnectionFailed'), { duration: 10000 });
      }
    } catch (err) {
      console.error('Test connection error:', err);
      setConnectionStatus('disconnected');
      toast.error(t('connectionTestFailed'));
    } finally {
      setTesting(false);
    }
  }

  async function handleVerifyRegistration() {
    setVerifyingRegistration(true);
    setRegistrationProbe(null);
    try {
      const res = await fetch('/api/whatsapp/config/verify-registration', {
        method: 'GET',
      });
      const data = (await res.json()) as RegistrationProbe;
      setRegistrationProbe(data);
      if (data.live) {
        toast.success(t('fullyWired'));
      } else {
        toast.error(
          t('notFullyRegistered'),
          { duration: 8000 },
        );
      }
      if (accountId) await fetchConfig(accountId);
    } catch (err) {
      console.error('verify-registration failed:', err);
      toast.error(t('verifyEndpointUnreachable'));
    } finally {
      setVerifyingRegistration(false);
    }
  }

  async function handleReset() {
    if (!confirm(t('resetConfirm'))) {
      return;
    }

    try {
      setResetting(true);
      const res = await fetch('/api/whatsapp/config', { method: 'DELETE' });
      const data = await res.json();

      if (!res.ok) {
        toast.error(data.error || t('resetFailed'));
        return;
      }

      toast.success(t('resetDone'));
      setConfig(null);
      setPhoneNumberId('');
      setWabaId('');
      setAccessToken('');
      setVerifyToken('');
      setHasVerifyToken(false);
      setTokenEdited(false);
      setVerifyEdited(false);
      setGatewayUrl('');
      setGatewaySessionId('');
      setGatewayApiKey('');
      setGatewayKeyEdited(false);
      setGatewayWebhookSecret('');
      setGatewaySecretEdited(false);
      setHasSavedGatewayKey(false);
      setHasSavedGatewaySecret(false);
      setGatewayTestMessage(null);
      setConnectionStatus('disconnected');
      setResetReason(null);
      setStatusMessage('');
      setStatusMeta(null);
      setSaveFailure(null);
      setWabaSubscription(null);
    } catch (err) {
      console.error('Reset error:', err);
      toast.error(t('resetFailed'));
    } finally {
      setResetting(false);
    }
  }

  function handleCopyWebhookUrl() {
    navigator.clipboard.writeText(webhookUrl);
    toast.success(t('webhookCopied'));
  }

  if (loading) {
    return (
      <section className="animate-in fade-in-50 duration-200">
        <SettingsPanelHead
          title={t("title")}
          description={t("description")}
        />
        <div className="flex items-center justify-center py-12">
          <Loader2 className="size-6 animate-spin text-primary" />
        </div>
      </section>
    );
  }

  const showResetBanner = resetReason === 'token_corrupted';

  // Step + code + trace id in small muted text, so a user can quote
  // them to Meta support (issue #505). The step names are wire values
  // from the route, shown verbatim.
  const renderMetaDetails = (meta: MetaErrorMeta) => (
    <div className="mt-2 space-y-0.5 text-[11px] leading-relaxed text-muted-foreground break-all">
      <p>
        {t('metaErrorStep')}: <code>{meta.step}</code>
        {meta.code !== null && meta.code !== undefined && (
          <>
            {' · '}
            {t('metaErrorCode')}:{' '}
            <code>
              {meta.code}
              {meta.subcode !== null && meta.subcode !== undefined ? `/${meta.subcode}` : ''}
            </code>
          </>
        )}
        {meta.fbtrace_id && (
          <>
            {' · '}
            {t('metaErrorTrace')}: <code>{meta.fbtrace_id}</code>
          </>
        )}
      </p>
      {meta.message && (
        <p>
          {t('metaErrorMessage')}: {meta.message}
        </p>
      )}
      <p>{t('metaErrorDetailsHint')}</p>
    </div>
  );

  return (
    <section className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead
        title={t("title")}
        description={t("description")}
      />
      <div className={provider === 'meta' ? 'grid gap-6 lg:grid-cols-[1fr_380px]' : 'grid gap-6'}>
      {/* Main config form */}
      <div className="space-y-6">
        {/* Corrupted-token reset banner */}
        {showResetBanner && (
          <Alert className="bg-amber-950/40 border-amber-600/40">
            <div className="flex items-start gap-3">
              <AlertTriangle className="size-5 text-amber-400 mt-0.5 shrink-0" />
              <div className="flex-1">
                <AlertTitle className="text-amber-200 mb-1">
                  {t('tokenCorrupted')}
                </AlertTitle>
                <AlertDescription className="text-amber-100/80 text-sm">
                  {statusMessage}
                </AlertDescription>
                <Button
                  onClick={handleReset}
                  disabled={resetting}
                  size="sm"
                  className="mt-3 bg-amber-600 hover:bg-amber-700 text-white"
                >
                  {resetting ? (
                    <>
                      <Loader2 className="size-4 animate-spin" />
                      {t('resetting')}
                    </>
                  ) : (
                    <>
                      <RotateCcw className="size-4" />
                      {t('resetConfig')}
                    </>
                  )}
                </Button>
              </div>
            </div>
          </Alert>
        )}

        {/* Last save failed — why, which field, and what to quote to Meta */}
        {saveFailure && (
          <Alert className="bg-red-950/30 border-red-700/50">
            <div className="flex items-start gap-3">
              <XCircle className="size-5 text-red-400 mt-0.5 shrink-0" />
              <div className="flex-1 min-w-0">
                <AlertTitle className="text-red-200 mb-1">{t('lastSaveFailed')}</AlertTitle>
                <AlertDescription className="text-red-100/80 text-sm">
                  {saveFailure.message}
                </AlertDescription>
                {saveFailure.meta && renderMetaDetails(saveFailure.meta)}
              </div>
            </div>
          </Alert>
        )}

        {/* Connection Status */}
        <Alert className="bg-card border-border">
          <div className="flex items-center gap-2">
            {connectionStatus === 'connected' ? (
              <CheckCircle2 className="size-4 text-primary" />
            ) : (
              <XCircle className="size-4 text-red-500" />
            )}
            <AlertTitle className="text-foreground mb-0">
              {connectionStatus === 'connected'
                ? provider === 'wa_akg'
                  ? t('gatewaySessionConnected')
                  : t('credentialsValid')
                : t('notConnected')}
            </AlertTitle>
          </div>
          <AlertDescription className="text-muted-foreground">
            {connectionStatus === 'connected'
              ? provider === 'wa_akg'
                ? statusMessage || t('gatewayConnectedDesc')
                : t('connectedDesc')
              : statusMessage ||
                (provider === 'wa_akg' ? t('notConnectedQrDesc') : t('notConnectedDesc'))}
          </AlertDescription>
          {connectionStatus === 'connected' && wabaSubscription?.checked && (
            <p
              className={
                'mt-1 text-xs ' +
                (wabaSubscription.subscribed === false
                  ? 'text-amber-300'
                  : 'text-muted-foreground')
              }
            >
              {wabaSubscription.subscribed === false
                ? t('wabaNotSubscribed')
                : wabaSubscription.subscribed === true
                  ? t('wabaSubscribed')
                  : wabaSubscription.error}
            </p>
          )}
          {connectionStatus !== 'connected' && statusMeta && renderMetaDetails(statusMeta)}
        </Alert>

        {/* Registration Status — the "is it actually live?" check.
            Credentials being valid is necessary but not sufficient;
            without a successful /register call the number won't
            receive inbound events. Surface this dimension separately
            so users don't trust a misleading green banner. */}
        {config && provider === 'meta' && (
          <Alert
            className={
              isRegistered
                ? 'bg-emerald-950/30 border-emerald-700/50'
                : 'bg-amber-950/30 border-amber-700/50'
            }
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2">
                {isRegistered ? (
                  <CheckCircle2 className="size-4 text-emerald-400" />
                ) : (
                  <AlertTriangle className="size-4 text-amber-400" />
                )}
                <AlertTitle
                  className={
                    'mb-0 ' + (isRegistered ? 'text-emerald-200' : 'text-amber-200')
                  }
                >
                  {isRegistered
                    ? t('registered')
                    : t('notRegistered')}
                </AlertTitle>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={handleVerifyRegistration}
                disabled={verifyingRegistration}
                className="border-border bg-transparent text-foreground hover:bg-muted h-7"
              >
                {verifyingRegistration ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Zap className="size-3.5" />
                )}
                {t('verifyWithMeta')}
              </Button>
            </div>
            <AlertDescription className="text-muted-foreground mt-2 text-xs leading-relaxed">
              {isRegistered ? (
                <span
                  dangerouslySetInnerHTML={{
                    __html: t('subscribedSince', {
                      date: config.registered_at
                        ? new Date(config.registered_at).toLocaleString()
                        : t('unknownDate'),
                    }),
                  }}
                />
              ) : lastRegistrationError ? (
                <>
                  {t('lastAttemptFailed')}
                  <span className="text-red-300">
                    &quot;{lastRegistrationError}&quot;
                  </span>
                  . {t('retryHint')}
                </>
              ) : (
                <>{t('noRegistrationHint')}</>
              )}
            </AlertDescription>

            {registrationProbe && (
              <div className="mt-3 rounded border border-border bg-card/60 px-3 py-2 space-y-1.5 text-[11px]">
                <p className="font-medium text-foreground">
                  {t('diagnosticLastRun')}
                  <span className={registrationProbe.live ? 'text-emerald-400' : 'text-amber-400'}>
                    {registrationProbe.live ? t('live') : t('notLive')}
                  </span>
                </p>
                <ul className="space-y-0.5 text-muted-foreground">
                  {Object.entries(registrationProbe.checks).map(([k, v]) => (
                    <li key={k} className="flex items-center gap-1.5">
                      {v === true ? (
                        <CheckCircle2 className="size-3 text-emerald-400 shrink-0" />
                      ) : v === false ? (
                        <XCircle className="size-3 text-red-400 shrink-0" />
                      ) : (
                        <span className="size-3 rounded-full border border-border shrink-0" />
                      )}
                      <code className="text-muted-foreground">{k}</code>
                    </li>
                  ))}
                </ul>
                {(registrationProbe.errors ?? []).length > 0 && (
                  <ul className="pt-1 space-y-0.5 text-red-300">
                    {registrationProbe.errors?.map((e, i) => (
                      <li key={i}>• {e}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Alert>
        )}


        {/* Provider selector */}
        <Card>
          <CardHeader>
            <CardTitle className="text-foreground">{t('connectionType')}</CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('connectionTypeDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <RadioGroup
              value={provider}
              onValueChange={(v) => setProvider(v as 'meta' | 'wa_akg')}
              className="gap-3"
            >
              <label className="flex items-start gap-3 rounded-lg border border-border bg-muted/40 p-3 cursor-pointer">
                <RadioGroupItem value="meta" className="mt-0.5" />
                <span>
                  <span className="block text-sm font-medium text-foreground">
                    {t('providerMeta')}
                  </span>
                  <span className="block text-xs text-muted-foreground mt-0.5">
                    {t('providerMetaDesc')}
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-3 rounded-lg border border-border bg-muted/40 p-3 cursor-pointer">
                <RadioGroupItem value="wa_akg" className="mt-0.5" />
                <span>
                  <span className="block text-sm font-medium text-foreground">
                    {t('providerQr')}
                  </span>
                  <span className="block text-xs text-muted-foreground mt-0.5">
                    {t('providerQrDesc')}
                  </span>
                </span>
              </label>
            </RadioGroup>
          </CardContent>
        </Card>

        {provider === 'wa_akg' ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-foreground">{t('gatewayTitle')}</CardTitle>
              <CardDescription className="text-muted-foreground">
                {t('gatewayDesc')}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label className="text-muted-foreground">{t('gatewayUrl')}</Label>
                <Input
                  placeholder={t('gatewayUrlPlaceholder')}
                  value={gatewayUrl}
                  onChange={(e) => setGatewayUrl(e.target.value)}
                  className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                />
              </div>

              <div className="space-y-2">
                <Label className="text-muted-foreground">{t('gatewaySessionId')}</Label>
                <div className="flex gap-2">
                  <Input
                    placeholder={t('gatewaySessionIdPlaceholder')}
                    value={gatewaySessionId}
                    onChange={(e) => setGatewaySessionId(e.target.value)}
                    className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={openPairingModal}
                    className="shrink-0 border-border text-muted-foreground hover:text-foreground hover:bg-muted"
                  >
                    <Plus className="size-4" />
                    {t('createNewSession')}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">{t('gatewaySessionIdHint')}</p>
              </div>

              <div className="space-y-2">
                <Label className="text-muted-foreground">{t('gatewayApiKey')}</Label>
                <div className="relative">
                  <Input
                    type={showGatewayKey ? 'text' : 'password'}
                    placeholder={t('gatewayApiKeyPlaceholder')}
                    value={gatewayApiKey}
                    onChange={(e) => {
                      setGatewayApiKey(e.target.value);
                      setGatewayKeyEdited(true);
                    }}
                    onFocus={() => {
                      if (gatewayApiKey === MASKED_TOKEN) {
                        setGatewayApiKey('');
                        setGatewayKeyEdited(true);
                      }
                    }}
                    className="bg-muted border-border text-foreground placeholder:text-muted-foreground pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowGatewayKey(!showGatewayKey)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                  >
                    {showGatewayKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
                {hasSavedGatewayKey && !gatewayKeyEdited && (
                  <p className="text-xs text-muted-foreground">{t('gatewayKeySaved')}</p>
                )}
              </div>

              <details className="rounded-lg border border-border bg-muted/40 p-3">
                <summary className="cursor-pointer text-sm font-medium text-foreground">
                  {t('advancedWebhookSecret')}
                </summary>
                <div className="space-y-2 mt-3">
                  <Label className="text-muted-foreground">{t('webhookSecret')}</Label>
                  <div className="relative">
                    <Input
                      type={showGatewaySecret ? 'text' : 'password'}
                      placeholder={t('webhookSecretPlaceholder')}
                      value={gatewayWebhookSecret}
                      onChange={(e) => {
                        setGatewayWebhookSecret(e.target.value);
                        setGatewaySecretEdited(true);
                      }}
                      onFocus={() => {
                        if (gatewayWebhookSecret === MASKED_TOKEN) {
                          setGatewayWebhookSecret('');
                          setGatewaySecretEdited(true);
                        }
                      }}
                      className="bg-muted border-border text-foreground placeholder:text-muted-foreground pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowGatewaySecret(!showGatewaySecret)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                    >
                      {showGatewaySecret ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                    </button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {hasSavedGatewaySecret && !gatewaySecretEdited
                      ? t('webhookSecretSaved')
                      : ''}
                    {t('webhookSecretHint')}
                  </p>
                </div>
              </details>

              <div className="flex flex-wrap items-center gap-3">
                <Button
                  variant="outline"
                  onClick={handleTestGateway}
                  disabled={testingGateway}
                  className="border-border text-muted-foreground hover:text-foreground hover:bg-muted"
                >
                  {testingGateway ? (
                    <>
                      <Loader2 className="size-4 animate-spin" />
                      {t('testing')}
                    </>
                  ) : (
                    <>
                      <Zap className="size-4" />
                      {t('testGatewayConnection')}
                    </>
                  )}
                </Button>
                {gatewayTestMessage && (
                  <p className="text-xs text-muted-foreground max-w-md">
                    {gatewayTestMessage}
                  </p>
                )}
              </div>

              <Alert className="bg-amber-950/30 border-amber-700/50">
                <div className="flex items-start gap-3">
                  <AlertTriangle className="size-5 text-amber-400 mt-0.5 shrink-0" />
                  <AlertDescription className="text-amber-100/80 text-sm">
                    {t('banWarning')}
                  </AlertDescription>
                </div>
              </Alert>
            </CardContent>
          </Card>
        ) : (
        <>
        {/* API Credentials */}
        <Card>
          <CardHeader>
            <CardTitle className="text-foreground">{t('apiCredentialsTitle')}</CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('apiCredentialsDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('phoneNumberId')}</Label>
              <Input
                placeholder={t('phoneNumberIdPlaceholder')}
                value={phoneNumberId}
                onChange={(e) => setPhoneNumberId(e.target.value)}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('wabaId')}</Label>
              <Input
                placeholder={t('wabaIdPlaceholder')}
                value={wabaId}
                onChange={(e) => setWabaId(e.target.value)}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('accessToken')}</Label>
              <div className="relative">
                <Input
                  type={showToken ? 'text' : 'password'}
                  placeholder={t('accessTokenPlaceholder')}
                  value={accessToken}
                  onChange={(e) => {
                    setAccessToken(e.target.value);
                    setTokenEdited(true);
                  }}
                  onFocus={() => {
                    if (accessToken === MASKED_TOKEN) {
                      setAccessToken('');
                      setTokenEdited(true);
                    }
                  }}
                  className="bg-muted border-border text-foreground placeholder:text-muted-foreground pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowToken(!showToken)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                >
                  {showToken ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
              {config && !tokenEdited && (
                <p className="text-xs text-muted-foreground">
                  {t('tokenHidden')}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('webhookVerifyToken')}</Label>
              <Input
                placeholder={t('webhookVerifyTokenPlaceholder')}
                value={verifyToken}
                onChange={(e) => {
                  setVerifyToken(e.target.value);
                  setVerifyEdited(true);
                }}
                onFocus={() => {
                  if (verifyToken === MASKED_TOKEN) {
                    setVerifyToken('');
                    setVerifyEdited(true);
                  }
                }}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
              <p className="text-xs text-muted-foreground">
                {hasVerifyToken && !verifyEdited
                  ? t('webhookVerifyTokenSaved')
                  : t('webhookVerifyTokenHint')}
              </p>
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">
                {t('twoStepPin')}
                <span className="ml-1 text-muted-foreground">{t('optional')}</span>
              </Label>
              <Input
                type="text"
                inputMode="numeric"
                maxLength={6}
                placeholder={t('pinPlaceholder')}
                value={pin}
                onChange={(e) =>
                  setPin(e.target.value.replace(/\D/g, '').slice(0, 6))
                }
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground tracking-widest"
              />
              <p className="text-xs text-muted-foreground leading-relaxed">
                <span dangerouslySetInnerHTML={{ __html: t('pinHint') }} />
              </p>
            </div>
          </CardContent>
        </Card>

        {/* Webhook URL */}
        <Card>
          <CardHeader>
            <CardTitle className="text-foreground">{t('webhookTitle')}</CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('webhookDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('webhookUrl')}</Label>
              <div className="flex gap-2">
                <Input
                  readOnly
                  value={webhookUrl}
                  className="bg-muted border-border text-muted-foreground font-mono text-sm"
                />
                <Button
                  variant="outline"
                  size="icon"
                  onClick={handleCopyWebhookUrl}
                  className="shrink-0 border-border text-muted-foreground hover:text-foreground hover:bg-muted"
                >
                  <Copy className="size-4" />
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>

        </>
        )}

        {/* Attachment retention. Only meaningful once a number is
            connected, since it governs what the webhook does with
            inbound media. */}
        {config && (
          <Card>
            <CardHeader>
              <CardTitle className="text-foreground">{t('mediaTitle')}</CardTitle>
              <CardDescription className="text-muted-foreground">
                {t('mediaDesc')}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="flex items-center justify-between gap-4 rounded-md border border-border p-3">
                <div>
                  <p className="text-sm font-medium text-foreground">
                    {t('mirrorInbound')}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t('mirrorInboundDesc')}
                  </p>
                  {!mirrorMedia && (
                    <p className="mt-1 text-xs text-amber-600 dark:text-amber-500">
                      {t('mirrorInboundOffWarning')}
                    </p>
                  )}
                </div>
                <Switch
                  checked={mirrorMedia}
                  onCheckedChange={handleToggleMirrorMedia}
                  disabled={savingMirror || !canEditSettings}
                  aria-label={t('mirrorInbound')}
                />
              </div>
            </CardContent>
          </Card>
        )}

        {/* Action Buttons */}
        <div className="flex flex-wrap gap-3">
          <Button
            onClick={handleSave}
            disabled={saving}
            className="bg-primary hover:bg-primary/90 text-primary-foreground"
          >
            {saving ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t('saving')}
              </>
            ) : (
              t('saveConfig')
            )}
          </Button>
          {provider === 'meta' && (
          <Button
            variant="outline"
            onClick={handleTestConnection}
            disabled={testing || !config}
            className="border-border text-muted-foreground hover:text-foreground hover:bg-muted"
          >
            {testing ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t('testing')}
              </>
            ) : (
              <>
                <Zap className="size-4" />
                {t('testConnection')}
              </>
            )}
          </Button>
          )}
          {config && (
            <Button
              variant="outline"
              onClick={handleReset}
              disabled={resetting}
              className="border-red-900 text-red-400 hover:text-red-300 hover:bg-red-950/40"
            >
              {resetting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('resetting')}
                </>
              ) : (
                <>
                  <RotateCcw className="size-4" />
                  {t('resetConfig')}
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      {/* Setup Instructions Sidebar (Meta only) */}
      {provider === 'meta' && (
      <div>
        <Card>
          <CardHeader>
            <CardTitle className="text-foreground text-base">{t('setupInstructions')}</CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('setupInstructionsDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Accordion>
              <AccordionItem className="border-border">
                <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                  <span className="flex items-center gap-2">
                    <span className="flex size-5 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">1</span>
                    {t('step1')}
                  </span>
                </AccordionTrigger>
                <AccordionContent className="text-muted-foreground">
                  <ol className="list-decimal list-inside space-y-1 text-sm">
                    <li dangerouslySetInnerHTML={{ __html: t('step1_1') }} />
                    <li>{t('step1_2')}</li>
                    <li>{t('step1_3')}</li>
                    <li>{t('step1_4')}</li>
                  </ol>
                </AccordionContent>
              </AccordionItem>

              <AccordionItem className="border-border">
                <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                  <span className="flex items-center gap-2">
                    <span className="flex size-5 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">2</span>
                    {t('step2')}
                  </span>
                </AccordionTrigger>
                <AccordionContent className="text-muted-foreground">
                  <ol className="list-decimal list-inside space-y-1 text-sm">
                    <li>{t('step2_1')}</li>
                    <li>{t('step2_2')}</li>
                    <li>{t('step2_3')}</li>
                  </ol>
                </AccordionContent>
              </AccordionItem>

              <AccordionItem className="border-border">
                <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                  <span className="flex items-center gap-2">
                    <span className="flex size-5 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">3</span>
                    {t('step3')}
                  </span>
                </AccordionTrigger>
                <AccordionContent className="text-muted-foreground">
                  <ol className="list-decimal list-inside space-y-1 text-sm">
                    <li>{t('step3_1')}</li>
                    <li dangerouslySetInnerHTML={{ __html: t.raw('step3_2') }} />
                    <li dangerouslySetInnerHTML={{ __html: t.raw('step3_3') }} />
                    <li dangerouslySetInnerHTML={{ __html: t.raw('step3_4') }} />
                  </ol>
                </AccordionContent>
              </AccordionItem>

              <AccordionItem className="border-border">
                <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                  <span className="flex items-center gap-2">
                    <span className="flex size-5 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">4</span>
                    {t('step4')}
                  </span>
                </AccordionTrigger>
                <AccordionContent className="text-muted-foreground">
                  <ol className="list-decimal list-inside space-y-1 text-sm">
                    <li>{t('step4_1')}</li>
                    <li>{t('step4_2')}</li>
                    <li dangerouslySetInnerHTML={{ __html: t.raw('step4_3') }} />
                    <li dangerouslySetInnerHTML={{ __html: t.raw('step4_4') }} />
                    <li>{t('step4_5')}</li>
                  </ol>
                </AccordionContent>
              </AccordionItem>
            </Accordion>

            <div className="mt-4 pt-4 border-t border-border">
              <a
                href="https://developers.facebook.com/docs/whatsapp/cloud-api/get-started"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-sm text-primary hover:text-primary/80 transition-colors"
              >
                <ExternalLink className="size-3.5" />
                {t('metaDocs')}
              </a>
            </div>
          </CardContent>
        </Card>
      </div>
      )}

      <Dialog
        open={pairingOpen}
        onOpenChange={(open) => {
          if (!open) closePairingModal();
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <QrCode className="size-5" />
              {t('createNewSession')}
            </DialogTitle>
            <DialogDescription>{t('pairingDesc')}</DialogDescription>
          </DialogHeader>

          {pairingPhase === 'naming' && (
            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('sessionName')}</Label>
              <Input
                placeholder={t('sessionNamePlaceholder')}
                value={pairingName}
                onChange={(e) => setPairingName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleCreateSession();
                }}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                autoFocus
              />
              <p className="text-xs text-muted-foreground">{t('sessionNameHint')}</p>
            </div>
          )}

          {pairingPhase === 'creating' && (
            <div className="flex items-center gap-3 py-6 text-sm text-muted-foreground">
              <Loader2 className="size-5 animate-spin" />
              {t('creatingSession')}
            </div>
          )}

          {(pairingPhase === 'pairing' ||
            pairingPhase === 'timeout' ||
            pairingPhase === 'error') && (
            <div className="space-y-3">
              {pairingQr && pairingPhase === 'pairing' ? (
                // Gateway-generated QR image (data URL). Plain img:
                // next/image cannot optimise data URLs.
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={pairingQr}
                  alt={t('qrAlt')}
                  className="mx-auto size-64 rounded-lg bg-white p-2"
                />
              ) : (
                <div className="mx-auto flex size-64 items-center justify-center rounded-lg bg-muted">
                  {pairingPhase === 'pairing' ? (
                    <Loader2 className="size-8 animate-spin text-muted-foreground" />
                  ) : (
                    <QrCode className="size-8 text-muted-foreground" />
                  )}
                </div>
              )}
              <ol className="list-decimal list-inside space-y-1 text-sm text-muted-foreground">
                <li>{t('pairingStep1')}</li>
                <li>{t('pairingStep2')}</li>
                <li>{t('pairingStep3')}</li>
              </ol>
              {pairingSessionId && (
                <p className="text-xs text-muted-foreground">
                  {t('sessionIdLabel')} <code>{pairingSessionId}</code>
                </p>
              )}
              {pairingMessage && (
                <p
                  className={
                    pairingPhase === 'pairing'
                      ? 'text-sm text-muted-foreground'
                      : 'text-sm text-destructive'
                  }
                >
                  {pairingMessage}
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={closePairingModal}>
              {t('cancel')}
            </Button>
            {pairingPhase === 'naming' && (
              <Button onClick={() => void handleCreateSession()} disabled={!pairingName.trim()}>
                {t('createSession')}
              </Button>
            )}
            {(pairingPhase === 'timeout' || pairingPhase === 'error') && (
              <Button onClick={() => void handlePairingRetry()}>
                <RotateCcw className="size-4" />
                {t('tryAgain')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </section>
  );
}
