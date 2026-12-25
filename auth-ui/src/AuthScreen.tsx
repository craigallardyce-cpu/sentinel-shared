import type { StorageLike } from './storage';
import React, { useState, useEffect, useRef } from 'react';
import { AlertTriangle, RefreshCw, LogOut, Trash2 } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { Device } from '@capacitor/device';
import type { Entitlements } from './entitlements';
import { refreshEntitlements, clearEntitlements, fetchEntitlements, writeEntitlements, readLapsedTrialEnd } from './entitlements';
import { resolveDeviceIdentity } from './deviceIdentity';

/**
 * Structural (not imported) subset of Supabase's SupabaseClient — avoids a
 * nominal-typing mismatch when this package's own installed copy of
 * @supabase/supabase-js differs from the consuming app's copy (each app's
 * `supabase` instance still satisfies this shape at runtime either way).
 */
export interface SupabaseClientLike {
  auth: {
    // `error` is surfaced so callers can separate two cases: offline-try-later (a
    // retryable fetch error, session left in storage) versus session-is-gone
    // (non-retryable, storage cleared). The offline grace path depends on that.
    getSession(): Promise<{ data: { session: any }; error?: any }>;
    onAuthStateChange(
      callback: (event: string, session: any) => void
    ): { data: { subscription: { unsubscribe: () => void } } };
    signInWithPassword(credentials: { email: string; password: string }): Promise<{ error: any }>;
    signUp(params: any): Promise<{ data: any; error: any }>;
    resend(params: any): Promise<{ error: any }>;
    signOut(options?: { scope?: 'global' | 'local' | 'others' }): Promise<{ error: any }>;
  };
  from(table: string): any;
  rpc(fn: string, args?: any): PromiseLike<{ data: any; error: any }>;
}

export interface AuthScreenProps {
  /**
   * Where the access flag, the offline grant and the entitlement cache live.
   *
   * Required rather than defaulted to the browser global: this package is
   * installed by three apps and one of them runs its server in the same process,
   * and the keys built from `accessStorageKey` are invisible to every check the
   * fleet has unless the app that owns the storage hands it over. Pass
   * `browserStorage()` from `@sentinel/settings` unless there is a reason not to.
   */
  storage: StorageLike;
  /** Two-word product name used in copy, e.g. "Harbor Sentinel". */
  appName: string;
  /**
   * The app's own glyph, drawn above its name on the sign-in and sign-up form
   * and on the licence check: the same element the app gives `AppShell` as
   * `brandIcon` (HarborSentinel's anchor, OceanSentinel's waves, VesselKeeper's
   * shield). Sized by this screen, so pass it unsized.
   *
   * There is deliberately no default. This screen used to draw VesselKeeper's
   * shield for every app (and HarborSentinel's anchor on the licence check), so
   * OceanSentinel's sign-in wore VesselKeeper's mark. An app that passes nothing
   * gets no glyph rather than another app's.
   */
  brandIcon?: React.ReactNode;
  /** One-word app id used in the "not connected to Supabase" message, e.g. "HarborSentinel". */
  appId: string;
  /** Storage key that gates access once a subscription is verified, e.g. "harborsentinel_access". */
  accessStorageKey: string;
  /** Supabase product id (tiers.product_id) that counts as an active subscription for this app. */
  productId: string;
  supabase: SupabaseClientLike;
  isConfigured: boolean;
  /**
   * Reads this computer's hardware id from the app's own backend, for the device
   * limit. Called only when the page was loaded from this computer (the desktop
   * app, or a browser on the boat computer); native uses Device.getId() and a
   * browser elsewhere on the LAN gets an id of its own (deviceIdentity.ts).
   */
  fetchMachineId: () => Promise<{ machineId: string }>;
  onAuthenticated: () => void;
  /**
   * A feature key this product needs in order to be useful on a desktop.
   * When set and the app is running on a desktop, an account whose tier does not
   * grant it is refused BEFORE a device slot is consumed. Omitted by products
   * that work fine on a desktop (VesselKeeper), so they are unaffected.
   */
  desktopRequiresFeature?: string;
  /** If set, any value under this old key is migrated to accessStorageKey on mount. */
  legacyStorageKey?: string;
  /** If true, shows "Run Offline (Local-Only Mode)" buttons that bypass auth entirely by calling onAuthenticated. */
  allowOfflineMode?: boolean;
  /**
   * How many days a device that has already verified online may keep running with no
   * reachable Supabase. 0 (the default) preserves the previous behaviour: once the
   * access token expires offline, the sign-in screen comes back.
   *
   * These are boat apps, and that default is wrong for them. `getSession()` returns the
   * stored session only while the access token is inside its lifetime; past that it
   * attempts a refresh, which offline fails, so it returns `session: null` and the user
   * is locked out of data sitting on their own disk. A passage outlasts any token
   * Supabase will issue -- 7 days is the ceiling.
   *
   * Safe to grant because offline reads come from the local cache and writes go to the
   * outbox: nothing reaches the database without a live token, so RLS is untouched.
   * This gate is a licensing decision, not a security boundary.
   */
  offlineGraceDays?: number;
  /**
   * The Terms version sign-up asks the person to agree to. Defaults to
   * `TERMS_VERSION`, which is what every app should use; a test passes one to
   * see the box before the Terms are published. Null shows no box.
   */
  termsVersion?: string | null;
  /**
   * Called once each time this screen sees the account's session end: the Sign
   * Out button on the no-plan screen, a sign-out made elsewhere, or a refresh
   * token the server rejected. By then the access flag, the offline grant and
   * the entitlement cache are already cleared.
   *
   * It is where an app drops what it holds for that account on this device: a
   * local cache, an outbox of queued writes, a settings store. Without it the
   * next account to sign in on the device starts with the previous one's data
   * (VesselKeeper review M1). The screen does not wait for it, so it may be
   * async and may call Supabase.
   *
   * This screen is only mounted until sign-in succeeds. `watchForSignOut` is
   * the same thing for the rest of the session.
   */
  onSignedOut?: () => void | Promise<void>;
}

/** Shape stored under `${accessStorageKey}_offline_grant`. */
interface OfflineGrant {
  userId: string;
  grantedAt: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The website's Delete account dialog, the same address each app's Settings
 * links to. Google Play requires a way to delete the account from inside the
 * app, and someone whose plan has ended never reaches Settings: this screen is
 * all they see, so it offers the link too.
 */
export const DELETE_ACCOUNT_URL = 'https://marinersentinel.com/account#delete-account';

/**
 * Opened the way `openExternal` in @sentinel/ui opens it (a new window, which
 * the Electron shell and the Android WebView hand to the system browser).
 * Inlined rather than imported so this package takes no new runtime import,
 * which every app would then have to alias.
 */
function openWebsitePage(url: string): void {
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
  } catch {
    /* nothing else to try; the website's Account page is the other way in */
  }
}

function openDeleteAccount(): void {
  openWebsitePage(DELETE_ACCOUNT_URL);
}

/**
 * Where "Forgot your password?" on the sign-in form goes: the website's Account
 * page, whose own sign-in form has the same link and emails a reset link. The
 * apps' Supabase client has no page to land a reset link on, so the reset stays
 * on the website. `#sign-in` opens that page on its sign-in form with the email
 * field, and the reset link under it, in view (website AccountView). A site
 * without it still opens the Account page.
 */
export const PASSWORD_RESET_URL = 'https://marinersentinel.com/account#sign-in';

/**
 * Where the link in a sign-up confirmation email returns to, for the same
 * reason: the website's Account page finishes it and says to go back to the app.
 * Used only while Supabase's "Confirm email" setting is on.
 */
export const EMAIL_CONFIRMED_URL = 'https://marinersentinel.com/account';

export const ALREADY_REGISTERED_MESSAGE =
  'There is already an account for that address. Sign in with its password, or choose Forgot your password?';
export const STILL_UNCONFIRMED_MESSAGE =
  "That address isn't confirmed yet. Open the link in the email first, then sign in.";
export const TOO_MANY_EMAILS_MESSAGE = 'Too many emails have been asked for. Wait a minute, then try again.';

const isUnconfirmed = (error: any) =>
  error?.code === 'email_not_confirmed' || /email not confirmed/i.test(error?.message || '');

/** Supabase's wording, except where it means nothing to the person reading it. */
const emailErrorText = (error: any, fallback: string): string =>
  error?.code === 'over_email_send_rate_limit' || error?.status === 429
    ? TOO_MANY_EMAILS_MESSAGE
    : error?.message || fallback;

/** The sign-up confirmation, worded as the Privacy Policy's section 11 sets the age. */
export const AGE_CONFIRMATION_LABEL = "I'm 18 or older, or the age of majority where I live if that is higher.";
export const AGE_REQUIRED_MESSAGE = 'To create an account, confirm that you are 18 or older, or the age of majority where you live.';

/** The two documents the sign-up agreement links to, on the website. */
export const TERMS_URL = 'https://marinersentinel.com/terms';
export const PRIVACY_URL = 'https://marinersentinel.com/privacy';

/**
 * The Terms of Service in force, named by the "last updated" date at the top of
 * the published Terms, and recorded on the account beside the time it was
 * agreed to (`terms_version`, `terms_accepted_at` in its user metadata).
 *
 * `null` until the Terms are published, and while it is null sign-up shows no
 * agreement box: the website's /terms page is still an outline that says no
 * terms are in force, and agreeing to it would mean nothing (Terms TD10;
 * docs-kb ROADMAP, "I agree to the Terms of Service and Privacy Policy").
 * Publishing the Terms sets this to their date, in the same change as the
 * website's `TERMS_VERSION` in `src/content/flags.ts`, and every later material
 * change to the Terms moves both. Apps pick it up at the next release's pin bump.
 */
export const TERMS_VERSION: string | null = null;
export const TERMS_AGREEMENT_LABEL = 'I agree to the Terms of Service and Privacy Policy.';
export const TERMS_REQUIRED_MESSAGE = 'To create an account, agree to the Terms of Service and Privacy Policy.';

function readOfflineGrant(storage: StorageLike, accessStorageKey: string): OfflineGrant | null {
  try {
    const raw = storage.getItem(`${accessStorageKey}_offline_grant`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.userId !== 'string' || typeof parsed?.grantedAt !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeOfflineGrant(storage: StorageLike, accessStorageKey: string, userId: string): void {
  try {
    storage.setItem(
      `${accessStorageKey}_offline_grant`,
      JSON.stringify({ userId, grantedAt: Date.now() })
    );
  } catch {
    // Storage unavailable or full. The grant is an optimisation; losing it only means
    // the user must be online next launch.
  }
}

function clearOfflineGrant(storage: StorageLike, accessStorageKey: string): void {
  try {
    storage.removeItem(`${accessStorageKey}_offline_grant`);
  } catch {
    /* ignore */
  }
}

/** Everything that lets this device in without proving itself again. */
function forgetVerifiedDevice(storage: StorageLike, accessStorageKey: string): void {
  try {
    storage.removeItem(accessStorageKey);
  } catch {
    /* ignore */
  }
  clearOfflineGrant(storage, accessStorageKey);
  clearEntitlements(storage, accessStorageKey);
}

/**
 * Runs an app's sign-out hook without waiting for it and without letting it
 * break the caller. auth-js calls its listeners while holding its session
 * lock, so a listener that awaited a hook which itself calls Supabase would
 * wait on a lock it is holding.
 */
function runSignedOutHook(hook: (() => void | Promise<void>) | undefined): void {
  if (!hook) return;
  try {
    const result = hook();
    if (result && typeof (result as Promise<void>).catch === 'function') {
      (result as Promise<void>).catch((err) => console.error('onSignedOut failed:', err));
    }
  } catch (err) {
    console.error('onSignedOut failed:', err);
  }
}

export interface WatchForSignOutOptions {
  storage: StorageLike;
  accessStorageKey: string;
  /** Called each time the session ends. Not awaited; may be async and may call Supabase. */
  onSignedOut: () => void | Promise<void>;
}

/**
 * Hear the session end after sign-in.
 *
 * `AuthScreen` listens for a sign-out only while it is on screen, and an app
 * takes it down the moment sign-in succeeds. From then on a session that was
 * revoked, or whose refresh token the server rejected, ended with nobody
 * listening: the app stayed open, every request failed, and queued edits were
 * sent with no session (VesselKeeper review M4).
 *
 * Call this when `onAuthenticated` fires and keep it for as long as the app is
 * open. On `SIGNED_OUT` it clears the access flag, the offline grant and the
 * entitlement cache, exactly as the screen does, then calls `onSignedOut`,
 * where the app drops that account's local data and shows the sign-in screen
 * again. Being offline is not a sign-out: auth-js keeps the stored session when
 * a refresh cannot reach the server, and no event fires.
 *
 * Returns the function that stops listening.
 */
export function watchForSignOut(supabase: SupabaseClientLike, options: WatchForSignOutOptions): () => void {
  const { storage, accessStorageKey, onSignedOut } = options;
  const { data } = supabase.auth.onAuthStateChange((event) => {
    if (event !== 'SIGNED_OUT') return;
    forgetVerifiedDevice(storage, accessStorageKey);
    runSignedOutHook(onSignedOut);
  });
  return () => data.subscription.unsubscribe();
}

/**
 * Whole days left on the offline grant, or 0 if there is none or it has lapsed.
 * Exported so apps can show the remaining allowance alongside their offline indicator.
 */
export function offlineGraceRemaining(storage: StorageLike, accessStorageKey: string, offlineGraceDays: number): number {
  if (offlineGraceDays <= 0) return 0;
  const grant = readOfflineGrant(storage, accessStorageKey);
  if (!grant) return 0;
  const elapsedDays = (Date.now() - grant.grantedAt) / DAY_MS;
  return Math.max(0, Math.ceil(offlineGraceDays - elapsedDays));
}

/**
 * True when getSession() came back empty because the network was unreachable, rather
 * than because the session is genuinely gone.
 *
 * auth-js reports a network failure as AuthRetryableFetchError and deliberately leaves
 * the stored session -- refresh token included -- in place, so reconnecting recovers it.
 * A revoked or invalid refresh token is a different, non-retryable error and clears
 * storage; that user signs in again, grant or no grant. Conflating the two would let a
 * revoked device keep working for the whole grace period.
 */
function isOfflineFailure(error: any): boolean {
  if (!error) return false;
  return (
    error.name === 'AuthRetryableFetchError' ||
    error.status === 0 ||
    /failed to fetch|network|offline/i.test(String(error.message || ''))
  );
}

/**
 * The grant this device may be admitted on with no session: it has verified
 * online before, and did so within the allowance. Null otherwise.
 */
function standingOfflineGrant(storage: StorageLike, accessStorageKey: string, offlineGraceDays: number): OfflineGrant | null {
  if (!(offlineGraceDays > 0)) return null;
  let verifiedBefore = false;
  try {
    verifiedBefore = storage.getItem(accessStorageKey) === 'true';
  } catch {
    verifiedBefore = false;
  }
  if (!verifiedBefore) return null;
  const grant = readOfflineGrant(storage, accessStorageKey);
  if (!grant || Date.now() - grant.grantedAt >= offlineGraceDays * DAY_MS) return null;
  return grant;
}

/**
 * The account an offline start was admitted as, or null.
 *
 * An offline start is admitted with no session at all: `getSession()` returns
 * none once the access token has outlived its lifetime and the refresh cannot
 * reach Supabase. An app that keys anything by account (its account settings
 * layer, a cache) was left treating that start as nobody, so account-scoped
 * settings read as defaults until the next online start (OceanSentinel review
 * M3). This answers who, by the rule this screen admits on, so no app keeps a
 * second copy of it:
 *
 * - `offlineGraceDays` is above zero;
 * - this device has verified online before, and within that many days;
 * - the session is missing because the network could not be reached: pass the
 *   `error` that came back from `getSession()`, or the browser reports itself
 *   offline.
 *
 * Anything else is null. In particular a device that was signed out, or whose
 * refresh token the server rejected, has had its grant cleared and gets null,
 * and so does a start that simply has no session while online.
 */
export function offlineGrantUserId(
  storage: StorageLike,
  accessStorageKey: string,
  offlineGraceDays: number,
  sessionError?: unknown
): string | null {
  const unreachable =
    isOfflineFailure(sessionError) || (typeof navigator !== 'undefined' && navigator.onLine === false);
  if (!unreachable) return null;
  return standingOfflineGrant(storage, accessStorageKey, offlineGraceDays)?.userId ?? null;
}

export function AuthScreen({
  appName,
  brandIcon,
  appId,
  storage,
  accessStorageKey,
  productId,
  supabase,
  isConfigured,
  fetchMachineId,
  onAuthenticated,
  desktopRequiresFeature,
  legacyStorageKey,
  allowOfflineMode = false,
  offlineGraceDays = 0,
  termsVersion = TERMS_VERSION,
  onSignedOut
}: AuthScreenProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isRegistering, setIsRegistering] = useState(false);
  // The address waiting for its confirmation link, while "Confirm email" is on
  // in Supabase. The form gives way to "Check your email" until it is null.
  const [confirmingEmail, setConfirmingEmail] = useState<string | null>(null);
  const [emailSentAgain, setEmailSentAgain] = useState(false);
  /*
    The Privacy Policy (section 11) sets the minimum age at 18, or the age of
    majority where the person lives if that is higher (19 in some provinces and
    the territories), and Gemini's terms require 18 while it still transcribes
    VHF audio. Sign-up asks for no birth date: the person confirms the line
    below, and the time they did is kept on the account as
    `age_confirmed_at` in its user metadata. The website's sign-up form asks
    the same thing in the same words.
  */
  const [ageConfirmed, setAgeConfirmed] = useState(false);
  // Terms TD10: a second box beside the age, once there are Terms to agree to.
  const [termsAgreed, setTermsAgreed] = useState(false);
  const [hasNoSubscription, setHasNoSubscription] = useState(false);
  // Epoch ms when this device's last-known trial for the product ended, if it
  // has; drives the no-plan screen's subtitle and nothing else.
  const [lapsedTrialEndMs, setLapsedTrialEndMs] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(true);
  // The access check now running, and for whom. See `checkAccess`.
  const accessCheck = useRef<{ userId: string; promise: Promise<void> } | null>(null);
  // Counts the sign-outs this screen has dealt with, so the Sign Out button can
  // tell whether auth-js reported the one it just asked for.
  const signOutsSeen = useRef(0);
  // The latest hook, so the listener registered on mount calls the current one.
  const signedOutHook = useRef(onSignedOut);
  signedOutHook.current = onSignedOut;

  /** A session ended: forget this device's standing, reset the screen, tell the app. */
  const sessionEnded = () => {
    signOutsSeen.current += 1;
    forgetVerifiedDevice(storage, accessStorageKey);
    setHasNoSubscription(false);
    setLapsedTrialEndMs(null);
    setChecking(false);
    runSignedOutHook(signedOutHook.current);
  };
  /*
    A store build says nothing about buying. Plans are sold on the website, and
    Google Play does not allow an app that sells nothing in-app to send people
    elsewhere to pay, or to word anything as an invitation to (Payments policy,
    consumption-only apps). Account management -- the device-limit message, a
    link to the account page -- is allowed and stays.

    Every native build counts, not just Android: there is no iPhone build yet,
    and outside the US Apple's rule is the same. The iPhone port is where a US
    storefront may get the website link back.
  */
  const storeBuild = Capacitor.isNativePlatform();

  useEffect(() => {
    if (!legacyStorageKey) return;
    const oldValue = storage.getItem(legacyStorageKey);
    if (oldValue !== null) {
      storage.setItem(accessStorageKey, oldValue);
      storage.removeItem(legacyStorageKey);
    }
    // Runs once on mount with the initial config; apps pass stable literals for these keys.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // Without real credentials, supabase.auth calls would silently hit a
    // placeholder and fail with an opaque network error.
    // Skip straight to the "not configured" screen instead.
    if (!isConfigured) {
      setChecking(false);
      return;
    }

    // Fast path: the browser already knows there is no network, and this device holds a
    // grant that has not lapsed. getSession() would spend a DNS or connect timeout
    // failing before reaching the same conclusion, which is dead time on the splash
    // screen every launch at sea. Admit now and let the session resolve behind the UI.
    //
    // navigator.onLine only ever short-circuits the wait -- it is not trusted as proof
    // of anything. It reports true on a LAN with no internet, and that case still falls
    // through to the real getSession() check below.
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      if (standingOfflineGrant(storage, accessStorageKey, offlineGraceDays)) {
        onAuthenticated();
        return;
      }
    }

    // Check active session on mount
    supabase.auth.getSession().then(({ data: { session }, error }) => {
      if (session) {
        // Opened with a stored session, nobody typed an email: the no-plan
        // screen names the account, so take it from the session.
        if (session.user?.email) setEmail((typed) => typed || session.user.email);
        checkAccess(session.user.id);
        return;
      }

      // No session. Offline that is expected rather than meaningful: the access token
      // has outlived its lifetime and the refresh could not reach Supabase. The stored
      // refresh token is still on disk and still valid server-side, so this device is
      // not signed out -- it is merely unable to say so right now.
      if (offlineGraceDays > 0 && isOfflineFailure(error)) {
        const grant = readOfflineGrant(storage, accessStorageKey);
        const verifiedBefore = storage.getItem(accessStorageKey) === 'true';
        const withinGrace = !!grant && Date.now() - grant.grantedAt < offlineGraceDays * DAY_MS;

        if (grant && verifiedBefore && withinGrace) {
          onAuthenticated();
          return;
        }
        if (grant && !withinGrace) {
          clearOfflineGrant(storage, accessStorageKey);
          setError(
            `This device has been offline for more than ${offlineGraceDays} days. Connect to the internet once to continue.`
          );
        }
      }

      setChecking(false);
    });

    const { data: authListener } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_IN' && session) {
        checkAccess(session.user.id);
      } else if (event === 'SIGNED_OUT') {
        // A real sign-out, or a refresh token the server rejected. Either way this
        // device has to prove itself again -- drop the offline allowance with it.
        sessionEnded();
      }
    });

    return () => {
      authListener.subscription.unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Background polling for active subscription
  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | null = null;
    // The session lookup is asynchronous, so the cleanup can run before the
    // timer exists. Without this the timer was then created with nothing left
    // to clear it, and polled every five seconds for the life of the page.
    let cancelled = false;

    if (hasNoSubscription) {
      supabase.auth.getSession().then(({ data: { session } }) => {
        if (session && !cancelled) {
          intervalId = setInterval(() => {
            checkAccessSilent(session.user.id);
          }, 5000);
        }
      });
    }

    return () => {
      cancelled = true;
      if (intervalId) clearInterval(intervalId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasNoSubscription]);

  /**
   * Throws if the entitlement cannot be determined; returns false only when it was
   * genuinely checked and found absent.
   *
   * This previously destructured `data` alone and discarded every `error`. A failed
   * lookup -- no network, a timeout, a permissions problem -- left `data` null, fell
   * past the guards, and returned false, which the caller cannot distinguish it from an
   * account that genuinely holds no subscription. The user was then told to go and buy
   * one.
   *
   * Worse, it defeated the offline fallback below: checkAccess only consults the cached
   * accessStorageKey flag from its catch block, and a function that returns false
   * instead of throwing never reaches it. A boat with a valid subscription and a
   * previously-verified device was shown a billing screen it could not act on, because
   * acting on it required the internet it did not have.
   *
   * Distinguishing the two is the whole point: "we could not check" keeps you working,
   * "you do not have one" does not.
   *
   * Reads the `active_user_*` views, which filter to a status of active or trialing
   * with an unexpired `current_period_end`, on the database's clock. A 30-day trial
   * therefore lapses on its own here, with no status flip to schedule.
   */
  const hasActiveSubscription = async (userId: string): Promise<boolean> => {
    let hasAccess = false;

    const { data: subs, error: subsError } = await supabase
      .from('active_user_subscriptions')
      .select('*, tiers(product_id)')
      .eq('user_id', userId);

    if (subsError) throw subsError;

    if (subs) {
      hasAccess = subs.some((s: any) => s.tiers?.product_id === productId);
    }

    if (!hasAccess) {
      const { data: userBundles, error: bundlesError } = await supabase
        .from('active_user_bundles')
        .select('bundle_tier_id')
        .eq('user_id', userId);

      if (bundlesError) throw bundlesError;

      if (userBundles && userBundles.length > 0) {
        const bundleTierIds = userBundles.map((b: any) => b.bundle_tier_id);
        const { data: mappings, error: mappingsError } = await supabase
          .from('bundle_tier_mappings')
          .select('product_tier_id, tiers!inner(product_id)')
          .in('bundle_tier_id', bundleTierIds);

        if (mappingsError) throw mappingsError;

        if (mappings) {
          hasAccess = mappings.some((m: any) => m.tiers?.product_id === productId);
        }
      }
    }

    return hasAccess;
  };

  // Silent check that doesn't trigger global loading spinners during polling
  const checkAccessSilent = async (userId: string) => {
    try {
      if (await hasActiveSubscription(userId)) {
        // Proceed with hardware registration
        await checkAccess(userId);
      }
    } catch (e) {
      console.error('Silent subscription check failed:', e);
    }
  };

  /**
   * One access check per account at a time.
   *
   * Several things ask at once. Opening with a stored session asks from
   * `getSession()` and again from the `SIGNED_IN` auth-js emits as it restores
   * that session (and emits again each time the window regains focus); sign-up
   * asks from its own handler and from the same event. Two checks running
   * together both find the device unregistered, both pass the limit, and both
   * insert it. A caller that arrives while a check for the same account is
   * running is given that check.
   */
  const checkAccess = (userId: string): Promise<void> => {
    const running = accessCheck.current;
    if (running && running.userId === userId) return running.promise;
    const promise: Promise<void> = runAccessCheck(userId).finally(() => {
      if (accessCheck.current?.promise === promise) accessCheck.current = null;
    });
    accessCheck.current = { userId, promise };
    return promise;
  };

  const runAccessCheck = async (userId: string) => {
    try {
      const hasAccess = await hasActiveSubscription(userId);

      if (hasAccess) {
        // Basic is a phone and tablet plan. A desktop computer has no GPS of
        // its own, so on the two watch apps a Basic tier cannot do the job it
        // was sold for on this machine.
        //
        // This sits BEFORE the devices table is read or written, and that
        // ordering is the whole point: Basic is max_devices 1, so a customer
        // who opens the desktop app first has their single slot consumed by
        // the machine that cannot run the watch, and the phone the plan is
        // actually for is then refused with "Device limit reached". Any
        // enforcement after the insert creates the lockout it means to prevent.
        //
        // Gated on the read, like `remote_backend`: it applies whether or not
        // this machine is already registered, so a boat that lapses from
        // Premium stops here immediately and works again the moment the
        // subscription returns. An existing devices row is never deleted —
        // refusing is not revoking, and an upgrade should just work.
        let entitlements: Entitlements | null = null;
        if (desktopRequiresFeature && !Capacitor.isNativePlatform()) {
          try {
            entitlements = await fetchEntitlements(supabase, userId, productId);
          } catch (featureErr) {
            // Fail OPEN. A failed lookup means "we could not check", which is
            // not "you do not have one" — the same doctrine as
            // hasActiveSubscription above and hasFeature with no cache. This
            // is a licensing decision, not a security boundary.
            console.error('Desktop entitlement check failed:', featureErr);
            entitlements = null;
          }

          if (entitlements && !entitlements.features.includes(desktopRequiresFeature)) {
            setError(`This plan runs on a phone or tablet, using that device's own GPS. A desktop computer has no GPS of its own, so ${appName} needs Premium to run here. Install ${appName} on your phone or tablet, or upgrade at marinersentinel.com/account.`);
            setHasNoSubscription(false);
            setChecking(false);
            return;
          }
        }

        // Enforce hardware device limits
        try {
          const { machineId, platformName, deviceModel } = await resolveDeviceIdentity({
            isNative: Capacitor.isNativePlatform(),
            nativePlatform: Capacitor.getPlatform(),
            getNativeId: () => Device.getId(),
            getNativeInfo: () => Device.getInfo(),
            fetchMachineId,
            hostname: typeof window !== 'undefined' ? window.location.hostname : '',
            userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
            storage,
            cookies:
              typeof document !== 'undefined'
                ? { read: () => document.cookie, write: (cookie) => { document.cookie = cookie; } }
                : undefined
          });

          // A slot is a DEVICE, held across the whole fleet: the subscription covers
          // every app it includes, so five devices means five machines that may run
          // any of them, not five per app.
          //
          // The identifier carries that. On the desktop fetchMachineId() reads real
          // hardware, so every fleet app on one computer reports the same value. On
          // native, Device.getId() is Settings.Secure.ANDROID_ID, which Android scopes
          // to the app's SIGNING KEY -- not to the package -- so apps signed with one
          // key share it and apps signed with different keys do not. The fleet signs
          // with one keystore, so one handset reports one machineId to all three apps.
          // That is load-bearing: if the three ever ship under different app signing
          // keys (Play App Signing assigns one per app unless told otherwise), a single
          // phone starts reporting three identifiers and this count silently becomes
          // per-app again.
          //
          // Rows stay per (device, product) so the account page can show which apps a
          // device runs. Only the COUNT is fleet-wide, and it counts distinct
          // identifiers -- see get_user_device_limits (website migration 056).
          const { data: knownRows, error: devError } = await supabase
            .from('devices')
            .select('id, product_id')
            .eq('user_id', userId)
            .eq('device_identifier', machineId);

          if (devError) throw devError;

          const existingDevice = (knownRows || []).find((r: any) => r.product_id === productId);
          // Any row at all means this hardware already holds one of the account's
          // slots. Registering it for a further app must therefore skip the limit
          // check entirely: a phone that is already one of five devices would
          // otherwise be refused the moment it opened the fourth fleet app, having
          // been counted against a ceiling it is itself part of.
          const deviceAlreadyCounted = (knownRows || []).length > 0;

          if (existingDevice) {
            await supabase
              .from('devices')
              .update({ last_active_at: new Date().toISOString() })
              .eq('id', existingDevice.id);
            // The label is refreshed on its own, after the check-in, so a database
            // without the column yet (website migration 084 not applied) or a
            // refused write costs the account page a label and nothing else. It
            // goes on every row of this hardware, so the device reads the same
            // whichever app registered it first; and an OS update shows up here.
            if (deviceModel) {
              try {
                await supabase
                  .from('devices')
                  .update({ device_model: deviceModel })
                  .eq('user_id', userId)
                  .eq('device_identifier', machineId);
              } catch (labelErr) {
                console.warn('Could not refresh the device label:', labelErr);
              }
            }
          } else {
            if (!deviceAlreadyCounted) {
              const { data: limits, error: limitErr } = await supabase.rpc('get_user_device_limits');
              if (limitErr) throw limitErr;

              if (limits && limits.length > 0) {
                const { active_devices, max_devices } = limits[0];
                if (active_devices >= max_devices) {
                  setError(`Device limit reached. You are using ${active_devices} of ${max_devices} device slots. Revoke a device on the Account Status page at marinersentinel.com/account to register this one.`);
                  setHasNoSubscription(false);
                  setChecking(false);
                  return;
                }
              }
            }

            const row = {
              user_id: userId,
              device_identifier: machineId,
              device_name: platformName,
              product_id: productId
            };

            let { error: insErr } = await supabase
              .from('devices')
              .insert(deviceModel ? { ...row, device_model: deviceModel } : row);

            // PGRST204: PostgREST does not know the column, which is a database
            // that has not had website migration 084 yet. Register without the
            // label rather than refuse the sign-in over a display string.
            if (insErr && insErr.code === 'PGRST204' && deviceModel) {
              ({ error: insErr } = await supabase.from('devices').insert(row));
            }

            if (insErr) throw insErr;
          }
        } catch (deviceErr: any) {
          console.error('Hardware verification failed:', deviceErr);
          if (storage.getItem(accessStorageKey) !== 'true') {
            setError(`Device verification failed: ${deviceErr.message || deviceErr}. Please check your connection.`);
            setChecking(false);
            return;
          }
        }

        storage.setItem(accessStorageKey, 'true');
        // Refresh the cached tier entitlements alongside every online
        // verification. A failed refresh keeps the previous cache — features
        // are never taken away because a lookup did not complete.
        //
        // The desktop guard above may already have fetched them; reuse that
        // result rather than a second round trip. It is only ever non-null
        // when the fetch succeeded, so the invariant holds either way: a
        // failure there leaves it null and falls back to refreshEntitlements,
        // which keeps the previous cache when it too cannot complete.
        if (entitlements) {
          writeEntitlements(storage, accessStorageKey, entitlements);
        } else {
          await refreshEntitlements(storage, supabase, userId, productId, accessStorageKey);
        }
        // Re-stamp on every online verification, so the clock runs from the last time
        // this device actually reached Supabase rather than from first sign-in.
        if (offlineGraceDays > 0) {
          writeOfflineGrant(storage, accessStorageKey, userId);
        }
        onAuthenticated();
      } else {
        // Why there is no plan, if this device knows: the entitlement cache from
        // the last successful verification is still standing here, because
        // nothing on the refused path writes or clears it. Read it now, at the
        // refusal, so a later sign-out clearing the cache cannot race the screen.
        setLapsedTrialEndMs(readLapsedTrialEnd(storage, accessStorageKey));
        setHasNoSubscription(true);
        setChecking(false);
      }
    } catch (err) {
      console.error(err);
      // The entitlement could not be checked -- not the same as not having one. A device
      // that has verified before keeps working, bounded by its grant when one is in use.
      const verifiedBefore = storage.getItem(accessStorageKey) === 'true';
      const grant = readOfflineGrant(storage, accessStorageKey);
      const withinGrace =
        offlineGraceDays > 0 && !!grant && Date.now() - grant.grantedAt < offlineGraceDays * DAY_MS;

      if (verifiedBefore && (offlineGraceDays === 0 || withinGrace)) {
        onAuthenticated();
      } else if (verifiedBefore && grant) {
        setError(
          `This device has been offline for more than ${offlineGraceDays} days. Connect to the internet once to continue.`
        );
        setChecking(false);
      } else {
        setError('Could not verify your licence. Connect to the internet and try again.');
        setChecking(false);
      }
    } finally {
      // Whatever the answer, the form is usable again. A typed sign-in sets
      // `loading` and its check runs from the SIGNED_IN event, not from the
      // handler, so nothing else was placed to clear it: an account refused
      // here (no plan, device limit, desktop needs Premium) was left with
      // "Checking..." and a disabled Sign Out, or a Sign In button stuck on
      // "Processing...".
      setLoading(false);
    }
  };

  const handleLogin = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setLoading(true);
    setError('');
    setEmailSentAgain(false);

    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (!error) {
      setConfirmingEmail(null);
      return;
    }
    setLoading(false);
    if (isUnconfirmed(error)) {
      if (confirmingEmail) setError(STILL_UNCONFIRMED_MESSAGE);
      else setConfirmingEmail(email.trim());
      return;
    }
    // From "Check your email", a password the account does not have goes back to
    // the form, with Forgot your password? under it. No connection stays put.
    if (error.status === 400) setConfirmingEmail(null);
    setError(error.message);
  };

  const handleResendConfirmation = async () => {
    setLoading(true);
    setError('');
    setEmailSentAgain(false);
    try {
      const { error } = await supabase.auth.resend({
        type: 'signup',
        email: confirmingEmail,
        options: { emailRedirectTo: EMAIL_CONFIRMED_URL }
      });
      if (error) throw error;
      setEmailSentAgain(true);
    } catch (err: any) {
      setError(emailErrorText(err, 'Could not send the email. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  const handleSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ageConfirmed) {
      setError(AGE_REQUIRED_MESSAGE);
      return;
    }
    if (termsVersion && !termsAgreed) {
      setError(TERMS_REQUIRED_MESSAGE);
      return;
    }
    setLoading(true);
    setError('');

    try {
      const defaultName = email.split('@')[0];
      const now = new Date().toISOString();
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: EMAIL_CONFIRMED_URL,
          data: {
            full_name: defaultName,
            age_confirmed_at: now,
            // Which Terms, and when: the evidence a clickwrap rests on.
            ...(termsVersion ? { terms_version: termsVersion, terms_accepted_at: now } : {})
          }
        }
      });

      if (error) throw error;

      const session = data?.session;
      if (session) {
        await checkAccess(session.user.id);
      } else {
        // "Confirm email" is on. For an address that already has an account
        // Supabase then reports no error: it returns a made-up user with no
        // identities, and sends nothing.
        setIsRegistering(false);
        const identities = data?.user?.identities;
        if (Array.isArray(identities) && identities.length === 0) {
          setError(ALREADY_REGISTERED_MESSAGE);
        } else {
          setConfirmingEmail(email.trim());
        }
      }
    } catch (err: any) {
      setError(emailErrorText(err, 'Failed to register account.'));
    } finally {
      setLoading(false);
    }
  };

  const handleSignOut = async () => {
    setLoading(true);
    const seen = signOutsSeen.current;
    try {
      // This device only. supabase-js signs out globally by default, which ended
      // the account's session on every phone, tablet and PC, and in every fleet
      // app, while their unexpired tokens kept them half working: the database
      // still took them and the AI functions did not (2026-11-16, a VesselKeeper
      // upload left with no description). Craig chose device-only the same day.
      await supabase.auth.signOut({ scope: 'local' });
    } catch (err) {
      console.error('Sign-out failed:', err);
    }
    // auth-js reports a sign-out it completed as SIGNED_OUT, which the listener
    // above has handled by now. Offline it reports nothing and leaves the
    // session stored, and the person has still asked to leave this account, so
    // this device forgets it either way and the app is told once.
    if (signOutsSeen.current === seen) sessionEnded();
    setError('');
    setLoading(false);
  };

  const triggerManualCheck = async () => {
    setLoading(true);
    setError('');
    const { data: { session } } = await supabase.auth.getSession();
    if (session) {
      await checkAccess(session.user.id);
    }
    setLoading(false);
  };

  if (!isConfigured) {
    return (
      <div className="min-h-screen bg-bg-panel flex items-center justify-center text-text-primary p-4">
        <div className="max-w-md w-full bg-bg-card rounded-xl border border-border-color shadow-2xl p-8 space-y-4 text-center">
          <div className="mx-auto bg-red/20 w-16 h-16 rounded-full flex items-center justify-center border border-red/50">
            <AlertTriangle className="w-8 h-8 text-red" />
          </div>
          <h1 className="text-2xl font-bold text-text-primary tracking-wide">Sign-In Unavailable</h1>
          <p className="text-sm text-text-secondary">
            {appId} isn't connected to Supabase, so sign-in and licensing can't be verified.
            Set <code className="text-text-secondary">SUPABASE_URL</code> and <code className="text-text-secondary">SUPABASE_ANON_KEY</code> (see <code className="text-text-secondary">.env.example</code>) and restart the app.
          </p>
        </div>
      </div>
    );
  }

  if (checking) {
    return (
      <div className="min-h-screen bg-bg-panel flex items-center justify-center text-text-primary">
        <div className="flex flex-col items-center gap-4">
          {brandIcon && (
            <span className="text-cyan animate-pulse [&>svg]:w-12 [&>svg]:h-12" aria-hidden data-testid="auth-brand-icon">
              {brandIcon}
            </span>
          )}
          <h2 className="text-xl font-bold">Verifying Sentinel License...</h2>
        </div>
      </div>
    );
  }

  // Render friendly block screen if account exists but lacks subscription
  if (hasNoSubscription) {
    return (
      <div className="min-h-screen bg-bg-panel flex items-center justify-center text-text-primary p-4">
        <div className="max-w-md w-full bg-bg-card rounded-xl border border-border-color shadow-2xl p-8 space-y-6">
          <div className="text-center">
            <div className="mx-auto bg-warning/20 w-16 h-16 rounded-full flex items-center justify-center mb-4 border border-warning/50">
              <AlertTriangle className="w-8 h-8 text-warning" />
            </div>
            <h1 className="text-2xl font-bold text-text-primary tracking-wide">No active plan</h1>
            <p className="text-sm text-text-secondary mt-2">
              {lapsedTrialEndMs !== null
                ? `Your ${appName} free trial ended on ${new Date(lapsedTrialEndMs).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })}.`
                : `No active ${appName} subscription found.`}
            </p>
          </div>

          {storeBuild ? (
            <div className="bg-bg-panel/60 p-4 rounded-xl border border-border-color/50 text-body-sm text-text-secondary leading-relaxed space-y-3">
              <p>
                {email && <>You are signed in as <strong>{email}</strong>. </>}
                If your plan is on another account, sign out and sign in with that one.
              </p>
              <p className="text-[13px] text-text-muted italic mt-2 animate-pulse">
                This app unlocks by itself as soon as this account has an active plan...
              </p>
            </div>
          ) : (
            <div className="bg-bg-panel/60 p-4 rounded-xl border border-border-color/50 text-body-sm text-text-secondary leading-relaxed space-y-3">
              <p className="font-semibold text-text-primary">To activate this device and unlock access:</p>
              <ol className="list-decimal pl-4 space-y-2">
                <li>Open your web browser and visit <strong className="text-cyan">marinersentinel.com</strong>.</li>
                <li>Sign in using your registered email: <strong>{email}</strong>.</li>
                <li>Choose a subscription plan and complete checkout.</li>
              </ol>
              <p className="text-[13px] text-text-muted italic mt-2 animate-pulse">
                This app will detect your payment and unlock automatically in the background...
              </p>
            </div>
          )}

          <div className="flex flex-col gap-3">
            <div className="flex gap-3">
              <button
                onClick={triggerManualCheck}
                disabled={loading}
                className="flex-1 bg-cyan hover:bg-cyan text-bg-app font-bold py-3 px-4 rounded-md transition-all flex items-center justify-center gap-2 disabled:opacity-50"
              >
                <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                {loading ? 'Checking...' : 'Check Again'}
              </button>
              <button
                onClick={handleSignOut}
                disabled={loading}
                className="px-4 py-3 bg-bg-card-hover hover:bg-bg-highest text-text-primary font-bold rounded-md transition-colors flex items-center justify-center gap-2 disabled:opacity-50"
              >
                <LogOut className="w-4 h-4" />
                Sign Out
              </button>
            </div>

            <button
              type="button"
              onClick={openDeleteAccount}
              className="w-full text-body-sm text-text-secondary hover:text-red font-semibold py-2 flex items-center justify-center gap-2 transition-colors"
            >
              <Trash2 className="w-4 h-4" />
              Delete account
            </button>
            <p className="-mt-2 text-[13px] text-text-muted text-center">
              Opens our website, where you sign in again to confirm.
            </p>

            {allowOfflineMode && (
              <>
                <div className="relative flex py-1 items-center">
                  <div className="flex-grow border-t border-border-color"></div>
                  <span className="flex-shrink mx-4 text-text-muted text-[13px] font-semibold uppercase tracking-wider">or</span>
                  <div className="flex-grow border-t border-border-color"></div>
                </div>

                <button
                  onClick={onAuthenticated}
                  className="w-full bg-bg-card-hover hover:bg-bg-card-hover text-text-secondary font-semibold py-2.5 px-4 rounded-md transition-all border border-border-color text-body-sm"
                >
                  Run Offline (Local-Only Mode)
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-bg-panel flex items-center justify-center text-text-primary p-4">
      <div className="max-w-md w-full bg-bg-card rounded-xl border border-border-color shadow-2xl overflow-hidden">
        <div className="p-8 text-center bg-bg-card border-b border-border-color">
          {brandIcon && (
            <div
              className="mx-auto bg-cyan/20 w-16 h-16 rounded-full flex items-center justify-center mb-4 border border-cyan/50 text-cyan [&>svg]:w-8 [&>svg]:h-8"
              aria-hidden
              data-testid="auth-brand-icon"
            >
              {brandIcon}
            </div>
          )}
          <h1 className="text-2xl font-heading font-semibold text-text-primary">{appName}</h1>
          <p className="text-sm text-text-secondary mt-2">
            {confirmingEmail ? 'Check your email' : isRegistering ? 'Create your credentials for free' : 'Sign in to continue'}
          </p>
        </div>

        {confirmingEmail ? (
        <div className="p-8 space-y-6">
          {error && (
            <div role="alert" className="bg-red/10 border border-red/50 p-4 rounded-md flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-red shrink-0 mt-0.5" />
              <p className="text-sm text-red">{error}</p>
            </div>
          )}
          <div className="space-y-3 text-sm text-text-secondary leading-relaxed">
            <p>
              We sent a link to{' '}
              <span className="font-semibold text-text-primary break-all">{confirmingEmail}</span>. Open it, on this
              device or another, to confirm the address. Then come back here and sign in.
            </p>
            <p role="status">
              {emailSentAgain
                ? 'We have sent the email again. Use the link in the newest one.'
                : 'It can take a few minutes. Check the spam folder if it does not arrive.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => handleLogin()}
            disabled={loading}
            className="w-full bg-cyan hover:bg-cyan text-bg-app font-bold py-3 px-4 rounded-md transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {loading ? 'Processing...' : "I've confirmed, sign in"}
          </button>
          <div className="flex flex-col items-center gap-4">
            <button
              type="button"
              onClick={handleResendConfirmation}
              disabled={loading}
              className="text-body-sm font-semibold text-cyan hover:underline disabled:opacity-50"
            >
              Send the email again
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmingEmail(null);
                setEmailSentAgain(false);
                setError('');
              }}
              className="text-body-sm font-semibold text-cyan hover:underline"
            >
              Use a different email address
            </button>
          </div>
        </div>
        ) : (
        <form onSubmit={isRegistering ? handleSignUp : handleLogin} className="p-8 space-y-6">
          {error && (
            <div className="bg-red/10 border border-red/50 p-4 rounded-md flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-red shrink-0 mt-0.5" />
              <p className="text-sm text-red">{error}</p>
            </div>
          )}

          <div className="space-y-4">
            <div>
              <label className="block text-label text-text-secondary mb-2">Email</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full bg-bg-panel border border-border-color rounded-md px-4 py-3 text-text-primary focus:outline-none focus:border-cyan focus:ring-1 focus:ring-cyan transition-colors"
                placeholder="captain@vessel.com"
                required
              />
            </div>
            <div>
              <label className="block text-label text-text-secondary mb-2">Password</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full bg-bg-panel border border-border-color rounded-md px-4 py-3 text-text-primary focus:outline-none focus:border-cyan focus:ring-1 focus:ring-cyan transition-colors"
                placeholder="••••••••"
                required
              />
              {!isRegistering && (
                <button
                  type="button"
                  onClick={() => openWebsitePage(PASSWORD_RESET_URL)}
                  className="mt-2 text-body-sm text-cyan hover:underline"
                >
                  Forgot your password?
                </button>
              )}
            </div>
          </div>

          {isRegistering && (
            <label className="flex items-start gap-3 text-body-sm text-text-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={ageConfirmed}
                onChange={(e) => setAgeConfirmed(e.target.checked)}
                className="mt-0.5 h-5 w-5 shrink-0 accent-cyan cursor-pointer"
                required
              />
              <span>{AGE_CONFIRMATION_LABEL}</span>
            </label>
          )}

          {isRegistering && termsVersion && (
            <div className="flex items-start gap-3 text-body-sm text-text-secondary">
              <input
                type="checkbox"
                checked={termsAgreed}
                onChange={(e) => setTermsAgreed(e.target.checked)}
                aria-label={TERMS_AGREEMENT_LABEL}
                className="mt-0.5 h-5 w-5 shrink-0 accent-cyan cursor-pointer"
                required
              />
              {/*
                Not a <label>: a button inside one is labelled by it too, so the
                box would share its name with both links. The sentence ticks
                the box itself, except where a link was pressed. The links open
                the system browser, as the delete link does; Play allows them in
                a store build, since neither sells anything.
              */}
              <span
                className="cursor-pointer"
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest('button')) return;
                  setTermsAgreed((v) => !v);
                }}
              >
                I agree to the{' '}
                <button type="button" onClick={() => openWebsitePage(TERMS_URL)} className="text-cyan hover:underline">
                  Terms of Service
                </button>{' '}
                and{' '}
                <button type="button" onClick={() => openWebsitePage(PRIVACY_URL)} className="text-cyan hover:underline">
                  Privacy Policy
                </button>
                .
              </span>
            </div>
          )}

          <div className="space-y-4">
            <button
              type="submit"
              disabled={loading}
              className="w-full bg-cyan hover:bg-cyan text-bg-app font-bold py-3 px-4 rounded-md transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {loading ? 'Processing...' : isRegistering ? 'Register Account' : 'Sign In'}
            </button>

            {isRegistering && (
              <p className="text-[13px] text-text-secondary text-center leading-relaxed px-4">
                {storeBuild
                  ? 'Creating an account registers your credentials.'
                  : 'Billing setup is handled externally on our website. Creating an account registers your credentials.'}
              </p>
            )}

            <div className="text-center pt-2">
              <button
                type="button"
                onClick={() => {
                  setIsRegistering(!isRegistering);
                  setAgeConfirmed(false);
                  setError('');
                }}
                className="text-body-sm font-semibold text-cyan hover:text-cyan transition-colors"
              >
                {isRegistering ? 'Already have an account? Sign In' : "Don't have an account? Create one"}
              </button>
            </div>

            {allowOfflineMode && (
              <>
                <div className="relative flex py-2 items-center">
                  <div className="flex-grow border-t border-border-color"></div>
                  <span className="flex-shrink mx-4 text-text-muted text-[13px] font-semibold uppercase tracking-wider">or</span>
                  <div className="flex-grow border-t border-border-color"></div>
                </div>

                <button
                  type="button"
                  onClick={onAuthenticated}
                  className="w-full bg-bg-card-hover hover:bg-bg-highest text-text-primary font-semibold py-2.5 px-4 rounded-md transition-all border border-border-color cursor-pointer text-sm"
                >
                  Run Offline (Local-Only Mode)
                </button>
              </>
            )}
          </div>
        </form>
        )}
      </div>
    </div>
  );
}
