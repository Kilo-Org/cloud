import { audienceOfScope, resourceOriginOf } from '@kilocode/uts-contracts';
import { WEB_BASE_URL } from '@/lib/config';
import { currentAuthEpoch, isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { openDeliveryLookups } from './delivery-journal';
import { DELIVERY_SCOPE, MOBILE_SCOPES, mobileUtsConfig, PROFILE_SCOPE } from './uts-config';
import { MobileUtsError } from './uts-error';
import { isScopeRefusal, refresh, refreshOwnerAccess } from './uts-grant-refresh';
import {
  cleanupObligation,
  clearRevokedRecord,
  readRecord,
  retireWidgetSigner,
  type StoredGrant,
  writeRecord,
} from './uts-grant-store';
import { nativeWidgetKeySchema } from './uts-record-schema';
import { singleFlightGrantRestore, withStoredGrant } from './uts-restore-fence';

export type MobileUtsSession = {
  key: string;
  refreshToken: string;
  subject: { userId: string; grantId: string };
  tokens: Map<string, { value: string; expiresAt: number }>;
};

type Active = { session: MobileUtsSession; epoch: number; renewals: Map<string, Promise<string>> };
let active: Active | undefined = undefined;
type GrantRefusedHandler = (epoch: number, refreshToken: string) => Promise<void>;
let onGrantRefused: GrantRefusedHandler | undefined = undefined;

export function setMobileGrantRefusedHandler(handler: GrantRefusedHandler): () => void {
  onGrantRefused = handler;
  return () => {
    if (onGrantRefused === handler) {
      onGrantRefused = undefined;
    }
  };
}

const restoreProfile = singleFlightGrantRestore((key, refreshToken) =>
  refresh(key, refreshToken, PROFILE_SCOPE)
);

export type GrantRestore =
  | { kind: 'grant'; session: MobileUtsSession }
  | { kind: 'offline'; userId: string }
  | { kind: 'absent' }
  | { kind: 'superseded' }
  | { kind: 'retired' };

export async function restoreMobileGrant(
  epoch: number,
  isRestoreCurrent: () => boolean
): Promise<GrantRestore> {
  const owner = active;
  const record = await readRecord();
  if (record === null) {
    return { kind: 'absent' };
  }
  if (record.kind === 'revoking' && record.key !== undefined && isRestoreCurrent()) {
    // A crash or keychain lock can interrupt the native detach after the durable marker lands.
    await retireWidgetSigner(record.key).catch(() => undefined);
  }
  if (record.kind === 'revoking' && record.legacyAllowed === true) {
    return { kind: 'absent' };
  }
  if (record.kind !== 'grant') {
    return { kind: 'retired' };
  }
  const { key, refreshToken } = record;
  try {
    const { subject, tokens } = await restoreProfile(key, refreshToken);
    if (record.boundUserId !== undefined && subject.userId !== record.boundUserId) {
      throw new MobileUtsError('invalid_grant');
    }
    const confirmed = await withStoredGrant(record, () => ({
      kind: 'grant' as const,
      session: { key, refreshToken, subject, tokens },
    }));
    return confirmed ?? { kind: 'superseded' };
  } catch (error) {
    if (
      error instanceof MobileUtsError &&
      error.code === 'network_unavailable' &&
      record.boundUserId !== undefined
    ) {
      const userId = record.boundUserId;
      const confirmed = await withStoredGrant(record, () => {
        if (
          owner?.epoch === epoch &&
          active === owner &&
          isCurrentAuthEpoch(epoch) &&
          isRestoreCurrent()
        ) {
          active = undefined;
        }
        return { kind: 'offline' as const, userId };
      });
      return confirmed ?? { kind: 'superseded' };
    }
    if (isScopeRefusal(error)) {
      const refused = await withStoredGrant(record, async () => {
        const retiring: StoredGrant = {
          kind: 'revoking',
          refreshToken,
          key: nativeWidgetKeySchema.safeParse(key).data,
          legacyRetired: true,
          ...cleanupObligation(record),
        };
        await writeRecord(retiring);
        if (active?.session.refreshToken === refreshToken && active.session.key === key) {
          active = undefined;
        }
        await clearRevokedRecord(retiring).catch(() => undefined);
        return true;
      });
      const current = refused !== true ? await readRecord() : null;
      if (current?.kind === 'grant') {
        return { kind: 'superseded' };
      }
    }
    throw error;
  }
}

function assertSignInNotCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new MobileUtsError('superseded');
  }
}

// The grant write is the cutover: until it succeeds there is no managed owner
// or local record that can hide the detected legacy credential on restart. The
// account's delivery journal owes the lookup of the legacy rows before then.
export async function persistReconnectedMobileGrant(
  session: MobileUtsSession,
  boundUserId: string,
  assertIncumbent: () => void
): Promise<void> {
  const previous = await readRecord();
  if (active || session.subject.userId !== boundUserId) {
    throw new MobileUtsError('superseded');
  }
  assertIncumbent();
  if (previous !== null) {
    if (previous.kind !== 'revoking' || previous.legacyAllowed !== true) {
      throw new MobileUtsError('superseded');
    }
    await clearRevokedRecord(previous);
    assertIncumbent();
  }
  await openDeliveryLookups(boundUserId);
  const { key, refreshToken } = session;
  await writeRecord({
    kind: 'grant',
    key,
    refreshToken,
    boundUserId,
    legacyRetired: true,
    legacyCleanupPending: true,
  });
}

export async function persistMobileGrant(
  session: MobileUtsSession,
  signal: AbortSignal,
  prepareAccount?: () => Promise<void>
): Promise<void> {
  assertSignInNotCancelled(signal);
  if (active && isCurrentAuthEpoch(active.epoch)) {
    throw new MobileUtsError('superseded');
  }
  await prepareAccount?.();
  assertSignInNotCancelled(signal);
  const previous = await readRecord();
  const retirement = { legacyRetired: true as const, ...cleanupObligation(previous) };
  if (previous !== null && previous.kind !== 'retired') {
    await clearRevokedRecord(previous);
  }
  const { key, refreshToken } = session;
  // An abandoned staged record only carries a revocation obligation.
  await writeRecord({
    kind: 'revoking',
    refreshToken,
    key: nativeWidgetKeySchema.safeParse(key).data,
    ...retirement,
  });
  assertSignInNotCancelled(signal);
  // The final native write cannot be interrupted. Once it starts, the auth
  // transition owns completion even if the form unmounts. A remount waits
  // for that transition before restoring the account.
  await writeRecord({
    kind: 'grant',
    key,
    refreshToken,
    boundUserId: session.subject.userId,
    ...retirement,
  });
}

export function publishMobileGrant(session: MobileUtsSession, epoch: number): void {
  active = { session, epoch, renewals: new Map() };
}

/**
 * Loads the stored grant into a process with no grant in memory (a cold
 * background task), so its delivery cleanup can authorize. Only a grant bound
 * to an account qualifies. Answers that account and the auth epoch it serves,
 * or null when there is none or it cannot be confirmed now.
 */
export async function loadStoredGrantOwner(): Promise<{ userId: string; epoch: number } | null> {
  const epoch = currentAuthEpoch();
  const record = await readRecord();
  if (active !== undefined || record?.kind !== 'grant' || record.boundUserId === undefined) {
    return null;
  }
  const loadable = () => active === undefined && isCurrentAuthEpoch(epoch);
  const restored = await restoreMobileGrant(epoch, loadable);
  if (restored.kind !== 'grant' || !loadable()) {
    return null;
  }
  publishMobileGrant(restored.session, epoch);
  return { userId: restored.session.subject.userId, epoch };
}

export async function retireMobileGrant(): Promise<void> {
  const record = await readRecord().catch((error: unknown) => {
    if (error instanceof MobileUtsError && error.code === 'stored_grant_invalid') {
      return null;
    }
    throw error;
  });
  if (record === null || record.kind === 'retired') {
    if (record === null) {
      await writeRecord({ kind: 'retired', legacyCleanupPending: true });
    }
    active = undefined;
    return;
  }
  const retiring: StoredGrant = {
    kind: 'revoking',
    refreshToken: record.refreshToken,
    key: nativeWidgetKeySchema.safeParse(record.key).data,
    legacyRetired: true,
    ...cleanupObligation(record),
  };
  await writeRecord(retiring);
  active = undefined;
  // If the network is down, the durable retirement cannot restore the account.
  // The next sign-in retries revocation before it can replace this record.
  await clearRevokedRecord(retiring).catch(() => undefined);
}

export function requireMobileGrantOwner(userId: string, epoch: number): MobileUtsSession {
  const owner = active;
  if (
    !owner ||
    owner.epoch !== epoch ||
    owner.session.subject.userId !== userId ||
    !isCurrentAuthEpoch(epoch) ||
    isSignOutTeardownActive()
  ) {
    throw new MobileUtsError('superseded');
  }
  return owner.session;
}

export async function mobileDeliveryRetirementToken(epoch: number): Promise<string> {
  const owner = active;
  if (!owner || owner.epoch !== epoch || !isCurrentAuthEpoch(epoch)) {
    throw new MobileUtsError('superseded');
  }
  const { session } = owner;
  if (
    resourceOriginOf(mobileUtsConfig().environment, audienceOfScope(DELIVERY_SCOPE)) !==
    WEB_BASE_URL
  ) {
    throw new MobileUtsError('resource_not_available');
  }
  const cached = session.tokens.get(DELIVERY_SCOPE);
  if (cached && Date.now() < cached.expiresAt - 30_000) {
    return cached.value;
  }
  // This is a teardown credential. Do not invoke the normal refusal handler
  // while sign-out already owns the auth transition.
  const renewed = await refreshOwnerAccess(session, DELIVERY_SCOPE);
  if (active !== owner || !isCurrentAuthEpoch(epoch)) {
    throw new MobileUtsError('superseded');
  }
  return renewed.value;
}

async function renewAccess(owner: Active, scope: string): Promise<string> {
  const { session, epoch } = owner;
  try {
    const token = await refreshOwnerAccess(session, scope);
    if (active !== owner || !isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
      throw new MobileUtsError('superseded');
    }
    session.tokens.set(scope, token);
    return token.value;
  } catch (error) {
    if (
      isScopeRefusal(error) &&
      active === owner &&
      isCurrentAuthEpoch(epoch) &&
      !isSignOutTeardownActive()
    ) {
      active = undefined;
      await onGrantRefused?.(epoch, session.refreshToken);
    }
    throw error;
  } finally {
    owner.renewals.delete(scope);
  }
}

export async function mobileAccessToken(
  scope: string,
  origin: string,
  epoch: number
): Promise<string> {
  const { environment } = mobileUtsConfig();
  const owner = active;
  if (
    !owner ||
    owner.epoch !== epoch ||
    !isCurrentAuthEpoch(epoch) ||
    isSignOutTeardownActive() ||
    !MOBILE_SCOPES.includes(scope) ||
    resourceOriginOf(environment, audienceOfScope(scope)) !== origin
  ) {
    throw new MobileUtsError('resource_not_available');
  }
  const cached = owner.session.tokens.get(scope);
  if (cached && Date.now() < cached.expiresAt - 30_000) {
    return cached.value;
  }
  let promise = owner.renewals.get(scope);
  if (promise === undefined) {
    promise = renewAccess(owner, scope);
    owner.renewals.set(scope, promise);
  }
  const token = await promise;
  return token;
}
