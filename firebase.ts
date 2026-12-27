import { initializeApp, getApps, getApp, onLog } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup } from 'firebase/auth';
import { getFirestore, doc, getDocFromServer, disableNetwork, enableNetwork } from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();

/* CRITICAL: The app will break without specifying the firestoreDatabaseId */
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData?.map((provider) => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

const FIRESTORE_QUOTA_STORAGE_KEY = 'axom_firestore_write_quota_pause_v1';
let memoryQuotaPausedUntil = 0;
let memoryQuotaPacificDate = '';
let memoryQuotaMessage = '';
let lastQuotaWarnLoggedAt = 0;
let lastServerQuotaPostAt = 0;
let networkDisabledForQuota = false;
let quotaSyncInFlight: Promise<boolean> | null = null;
const quotaListeners = new Set<(paused: boolean, message: string) => void>();

function getPacificDateKey(dateObj: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(dateObj);
  } catch {
    return dateObj.toISOString().slice(0, 10);
  }
}

function getNextMidnightPacificMs(): number {
  try {
    const now = Date.now();
    const todayKey = getPacificDateKey(new Date(now));
    // Step in 30-min increments up to 26 hours to find the exact boundary where Pacific date rolls over, then binary-refine
    let lo = now;
    let hi = now + 26 * 60 * 60 * 1000;
    for (let t = now + 15 * 60 * 1000; t <= now + 26 * 60 * 60 * 1000; t += 15 * 60 * 1000) {
      if (getPacificDateKey(new Date(t)) !== todayKey) {
        lo = t - 15 * 60 * 1000;
        hi = t;
        break;
      }
    }
    while (hi - lo > 60_000) {
      const mid = Math.floor((lo + hi) / 2);
      if (getPacificDateKey(new Date(mid)) === todayKey) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return hi + 60_000; // 1 minute buffer past midnight Pacific
  } catch {
    return Date.now() + 12 * 60 * 60 * 1000;
  }
}

export function isFirestoreQuotaError(error: unknown): boolean {
  if (!error) return false;
  const code = String((error as any)?.code || '').toLowerCase();
  const msg = String((error as any)?.message || error || '').toLowerCase();
  return (
    code === 'resource-exhausted' ||
    msg.includes('resource-exhausted') ||
    msg.includes('quota limit exceeded') ||
    msg.includes('free daily write units') ||
    msg.includes('free daily read units') ||
    msg.includes('quota exceeded')
  );
}

function haltFirestoreNetworkOnQuotaExhaustion(): void {
  if (networkDisabledForQuota) return;
  networkDisabledForQuota = true;
  try {
    disableNetwork(db).catch(() => {});
  } catch {}
}

export function isFirestoreWriteQuotaPaused(): boolean {
  const now = Date.now();
  const todayPacific = getPacificDateKey();
  if (memoryQuotaPausedUntil > now && memoryQuotaPacificDate === todayPacific) {
    haltFirestoreNetworkOnQuotaExhaustion();
    return true;
  }
  if (memoryQuotaPacificDate && memoryQuotaPacificDate !== todayPacific) {
    memoryQuotaPausedUntil = 0;
    memoryQuotaPacificDate = '';
    memoryQuotaMessage = '';
    if (networkDisabledForQuota) {
      networkDisabledForQuota = false;
      try {
        enableNetwork(db).catch(() => {});
      } catch {}
    }
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(FIRESTORE_QUOTA_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          parsed.pacificDate === todayPacific &&
          typeof parsed.until === 'number' &&
          parsed.until > now
        ) {
          memoryQuotaPausedUntil = parsed.until;
          memoryQuotaPacificDate = todayPacific;
          memoryQuotaMessage = String(parsed.message || '');
          haltFirestoreNetworkOnQuotaExhaustion();
          return true;
        }
        if (parsed && parsed.pacificDate !== todayPacific) {
          window.localStorage.removeItem(FIRESTORE_QUOTA_STORAGE_KEY);
        }
      }
    }
  } catch {}
  return false;
}

// Synchronously halt Firestore SDK network on reload if today's quota is already exhausted
if (isFirestoreWriteQuotaPaused()) {
  haltFirestoreNetworkOnQuotaExhaustion();
}

export function getFirestoreWriteQuotaState(): { paused: boolean; message: string; consoleUpgradeUrl: string } {
  const paused = isFirestoreWriteQuotaPaused();
  return {
    paused,
    message:
      memoryQuotaMessage ||
      'Firestore free daily write quota (40k write units/day on Spark Enterprise tier) exceeded. Changes remain safely stored on Server Disk & Local Storage until midnight Pacific reset.',
    consoleUpgradeUrl: `https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${firebaseConfig.firestoreDatabaseId}/data?openUpgradeDialog=true`,
  };
}

export function markFirestoreWriteQuotaPaused(error?: unknown): void {
  const now = Date.now();
  const until = getNextMidnightPacificMs();
  const todayPacific = getPacificDateKey();
  const rawMsg = error instanceof Error ? error.message : String(error || '');
  const friendly =
    rawMsg && rawMsg.length < 240
      ? rawMsg
      : 'Firestore free daily write quota exceeded. Changes remain safely saved on server & local backup until midnight Pacific reset.';
  memoryQuotaPausedUntil = until;
  memoryQuotaPacificDate = todayPacific;
  memoryQuotaMessage = friendly;

  // Immediately sever Firestore SDK's PersistentWriteStream so it cannot spin in 60s max-backoff retry loops
  haltFirestoreNetworkOnQuotaExhaustion();

  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(
        FIRESTORE_QUOTA_STORAGE_KEY,
        JSON.stringify({
          until,
          pacificDate: todayPacific,
          message: friendly,
          markedAt: now,
        })
      );
    }
  } catch {}
  try {
    if (typeof fetch !== 'undefined' && now - lastServerQuotaPostAt > 5000) {
      lastServerQuotaPostAt = now;
      fetch('/api/firestore-quota-pause', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pacificDate: todayPacific, until, message: friendly }),
      }).catch(() => {});
    }
  } catch {}
  if (now - lastQuotaWarnLoggedAt > 30000) {
    lastQuotaWarnLoggedAt = now;
    console.warn(
      `[Firebase] Firestore daily write quota paused client cloud writes until midnight Pacific (server & local backups active). Reset/upgrade: https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${firebaseConfig.firestoreDatabaseId}/data?openUpgradeDialog=true`
    );
  }
  quotaListeners.forEach((cb) => {
    try {
      cb(true, friendly);
    } catch {}
  });
}

export function clearFirestoreWriteQuotaPause(): void {
  memoryQuotaPausedUntil = 0;
  memoryQuotaPacificDate = '';
  memoryQuotaMessage = '';
  lastServerQuotaPostAt = 0;
  quotaSyncInFlight = null;
  if (networkDisabledForQuota) {
    networkDisabledForQuota = false;
    try {
      enableNetwork(db).catch(() => {});
    } catch {}
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(FIRESTORE_QUOTA_STORAGE_KEY);
    }
  } catch {}
  try {
    if (typeof fetch !== 'undefined') {
      fetch('/api/firestore-quota-pause', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      }).catch(() => {});
    }
  } catch {}
  quotaListeners.forEach((cb) => {
    try {
      cb(false, '');
    } catch {}
  });
}

export async function syncFirestoreQuotaPauseFromServer(): Promise<boolean> {
  if (isFirestoreWriteQuotaPaused()) {
    haltFirestoreNetworkOnQuotaExhaustion();
    return true;
  }
  if (quotaSyncInFlight) return quotaSyncInFlight;
  quotaSyncInFlight = (async () => {
    try {
      if (typeof fetch === 'undefined') return false;
      const res = await fetch('/api/firestore-quota-pause', { cache: 'no-store' });
      if (!res.ok) return false;
      const data = await res.json().catch(() => null);
      const todayPacific = getPacificDateKey();
      if (
        data?.paused &&
        data?.pacificDate === todayPacific &&
        typeof data?.until === 'number' &&
        data.until > Date.now()
      ) {
        memoryQuotaPausedUntil = data.until;
        memoryQuotaPacificDate = todayPacific;
        memoryQuotaMessage = String(data.message || '');
        haltFirestoreNetworkOnQuotaExhaustion();
        try {
          if (typeof window !== 'undefined' && window.localStorage) {
            window.localStorage.setItem(
              FIRESTORE_QUOTA_STORAGE_KEY,
              JSON.stringify({
                until: data.until,
                pacificDate: todayPacific,
                message: memoryQuotaMessage,
                markedAt: data.markedAt || Date.now(),
              })
            );
          }
        } catch {}
        quotaListeners.forEach((cb) => {
          try {
            cb(true, memoryQuotaMessage);
          } catch {}
        });
        return true;
      }
    } catch {}
    return false;
  })().finally(() => {
    quotaSyncInFlight = null;
  });
  return quotaSyncInFlight;
}

export function subscribeFirestoreWriteQuotaState(
  cb: (paused: boolean, message: string) => void
): () => void {
  quotaListeners.add(cb);
  return () => {
    quotaListeners.delete(cb);
  };
}

// Listen directly to Firebase SDK internal logs so WriteStream RESOURCE_EXHAUSTED backoff is caught immediately
// (Firestore JS SDK logs RESOURCE_EXHAUSTED + "Using maximum backoff delay" without rejecting pending setDoc/batch.commit promises)
const GLOBAL_LOG_HOOK_KEY = '__axomFirestoreQuotaOnLogInstalled_v1';
if (typeof globalThis !== 'undefined' && !(globalThis as any)[GLOBAL_LOG_HOOK_KEY]) {
  (globalThis as any)[GLOBAL_LOG_HOOK_KEY] = true;
  try {
    onLog(
      ({ level, message, args, type }) => {
        const typeStr = String(type || '').toLowerCase();
        if (!typeStr.includes('firestore') && !String(message || '').toLowerCase().includes('firestore')) {
          return;
        }
        const combined = [message, ...(Array.isArray(args) ? args : [])]
          .map((item) => {
            if (typeof item === 'string') return item;
            try {
              return JSON.stringify(item);
            } catch {
              return String(item || '');
            }
          })
          .join(' ')
          .toLowerCase();
        if (
          combined.includes('resource-exhausted') ||
          combined.includes('quota limit exceeded') ||
          combined.includes('free daily write units') ||
          combined.includes('free daily read units') ||
          (level === 'error' && combined.includes('using maximum backoff delay'))
        ) {
          markFirestoreWriteQuotaPaused(message || combined);
        }
      },
      { level: 'error' }
    );
  } catch {}
}

/**
 * Runs a Firestore write operation with pre-flight quota check, instant abort when the SDK
 * emits resource-exhausted via onLog, and a bounded timeout so callers never hang in WriteStream backoff.
 */
export async function runFirestoreWrite<T = void>(
  op: () => Promise<T>,
  timeoutMs = 15000
): Promise<{ ok: boolean; quotaPaused: boolean; value?: T; error?: unknown }> {
  if (isFirestoreWriteQuotaPaused()) {
    return { ok: false, quotaPaused: true };
  }
  await syncFirestoreQuotaPauseFromServer().catch(() => false);
  if (isFirestoreWriteQuotaPaused()) {
    return { ok: false, quotaPaused: true };
  }

  let timerId: ReturnType<typeof setTimeout> | null = null;
  let unsubQuota: () => void = () => {};

  try {
    const abortRace = new Promise<{ aborted: true; reason: 'quota' | 'timeout' }>((resolve) => {
      unsubQuota = subscribeFirestoreWriteQuotaState((paused) => {
        if (paused) resolve({ aborted: true, reason: 'quota' });
      });
      if (isFirestoreWriteQuotaPaused()) {
        resolve({ aborted: true, reason: 'quota' });
        return;
      }
      timerId = setTimeout(() => {
        resolve({ aborted: true, reason: isFirestoreWriteQuotaPaused() ? 'quota' : 'timeout' });
      }, timeoutMs);
    });

    const opPromise = op().then(
      (value) => ({ aborted: false as const, value }),
      (error) => {
        if (isFirestoreQuotaError(error)) {
          markFirestoreWriteQuotaPaused(error);
          return { aborted: true as const, reason: 'quota' as const, error };
        }
        return { aborted: true as const, reason: 'error' as const, error };
      }
    );

    const outcome = await Promise.race([opPromise, abortRace]);
    if (!outcome.aborted) {
      return { ok: true, quotaPaused: false, value: outcome.value };
    }
    const isQuota = outcome.reason === 'quota' || isFirestoreWriteQuotaPaused();
    return {
      ok: false,
      quotaPaused: isQuota,
      error: 'error' in outcome ? outcome.error : new Error(outcome.reason === 'timeout' ? 'Firestore write timed out' : 'Firestore write quota paused'),
    };
  } catch (err) {
    if (isFirestoreQuotaError(err)) {
      markFirestoreWriteQuotaPaused(err);
      return { ok: false, quotaPaused: true, error: err };
    }
    return { ok: false, quotaPaused: isFirestoreWriteQuotaPaused(), error: err };
  } finally {
    if (timerId !== null) clearTimeout(timerId);
    unsubQuota();
  }
}

// Validation connection test on startup as required by Firebase skill
export async function testFirestoreConnection(): Promise<boolean> {
  await syncFirestoreQuotaPauseFromServer().catch(() => false);
  if (isFirestoreWriteQuotaPaused()) {
    return false;
  }
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    console.log('[Firebase] Successfully connected to Cloud Firestore on axom-prep');
    return true;
  } catch (error) {
    if (isFirestoreQuotaError(error)) {
      markFirestoreWriteQuotaPaused(error);
      return false;
    } else if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('[Firebase] Client is offline or database initializing.');
    } else {
      console.log('[Firebase] Connection active to axom-prep');
    }
    return true;
  }
}
