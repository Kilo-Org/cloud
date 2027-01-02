/* eslint-disable max-lines -- one stateful delivery teardown module: scope, session, and activity token lifecycle stay together */
import { Platform } from 'react-native';

import { addPushToStartTokenListener } from 'expo-widgets';

import { getActiveAgentsLiveActivity } from '@/glanceable-ios/active-agents-live-activity';
import { getActiveAccountUserId } from '@/lib/auth/active-account-state';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { unregisterActivityTokensAndTombstone } from '@/lib/auth/logout-cleanup';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  attemptLogoutReconciliation,
  awaitLogoutReconciliationSettled,
  hasPendingActivityUnregister,
} from '@/lib/auth/logout-reconciliation';
import { readStoredValueSafe } from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';
import { trpcClient } from '@/lib/trpc';

import {
  collectActivityToken,
  detachActivity,
  emptyActivityObservation,
  observeActivity,
} from './delivery-activity-observation';
import { type Registration, type RegistrationOutcome } from './delivery-registration-types';

import {
  _resetSessionActivityTokensForTests,
  collectSessionScopeTokens,
  sessionActivityTokens,
  unregisterSessionActivityToken,
} from './session-activity-tokens';
import {
  _resetAndroidSessionTokensForTests,
  androidSessionActivityTokens,
  releaseAndroidSessionScope,
} from './session-activity-tokens-android';
import {
  _resetSessionTokenIdentityForTests,
  readScopeTokenIdentitiesForAccount,
  readSessionTokenIdentitiesForScope,
  rememberScopeTokenIdentity,
  retireScopeTokenIdentities,
  retireSessionTokenIdentities,
  type SessionTokenAccount,
} from './session-token-identity';
import { enqueueTokenMutation, resetTokenMutationQueue } from './token-mutation-queue';
import {
  _resetUnregisterSessionForTests,
  deleteActivityTokens,
  noteObservedRegistration,
  readUnregisterAuthToken,
  unionTokens,
} from './unregister-session';
import { canRegisterActivityTokenKind } from './live-activity-switch';
import {
  type GlanceableDelivery,
  isActivityTokenBatch,
  setGlanceableDelivery,
} from './sink-registry';

let pushToStartToken: string | null = null;
let scopeRegistration: Registration | null = null;
let startSubscription: ReturnType<typeof addPushToStartTokenListener> | null = null;
// Keep every attempted token until its delete succeeds, including tokens rotated away by native.
const scopeTokens = new Set<string>();
const activityTokens = new Set<string>();
const observation = emptyActivityObservation(activityTokens);
let registerEpoch = 0;

// Pure suites must not load the native notification graph.
let getDevicePushTokenForTests: (() => Promise<string | null>) | null = null;
function getDevicePushTokenLazy(): () => Promise<string | null> {
  if (getDevicePushTokenForTests !== null) {
    return getDevicePushTokenForTests;
  }
  // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- lazy native load
  const { getDevicePushToken } = require('@/lib/notifications') as {
    getDevicePushToken: () => Promise<string | null>;
  };
  return getDevicePushToken;
}

function isCurrent(target: Registration): boolean {
  return (
    target.epoch === registerEpoch &&
    isCurrentAuthEpoch(target.authEpoch) &&
    !isSignOutActive() &&
    (target === scopeRegistration || target === observation.binding?.registration)
  );
}

async function canRegister(target: Registration): Promise<boolean> {
  if (!isCurrent(target)) {
    return false;
  }
  // Never wait for cleanup inside the mutation queue: cleanup needs that queue itself.
  if (target.userId !== null) {
    void attemptLogoutReconciliation(target.userId);
  }
  await awaitLogoutReconciliationSettled();
  return (
    isCurrent(target) && !(await hasPendingActivityUnregister(target.userId)) && isCurrent(target)
  );
}

async function registerToken(target: Registration, token: string): Promise<RegistrationOutcome> {
  if (!isCurrent(target) || !token || !canRegisterActivityTokenKind(target.kind)) {
    return 'obsolete';
  }
  target.token = token;
  if (target.registeredToken === token) {
    return 'success';
  }
  try {
    if (!(await canRegister(target))) {
      return isCurrent(target) ? 'cleanup-blocked' : 'obsolete';
    }
    return await enqueueTokenMutation(async (): Promise<RegistrationOutcome> => {
      if (!isCurrent(target) || target.token !== token) {
        return 'obsolete';
      }
      if (target.registeredToken === token) {
        return 'success';
      }
      target.tokens.add(token);
      const { kind, userId } = target;
      if (userId !== null && kind !== 'ios_activity') {
        await rememberScopeTokenIdentity({ userId }, token);
      }
      const answer = await trpcClient.user.registerActivityToken.mutate({
        token,
        kind: target.kind,
        platform: target.kind === 'android_ongoing' ? 'android' : 'ios',
        organizationId: target.organizationId,
      });
      noteObservedRegistration(token, undefined, answer.registration);
      target.registeredToken = token;
      return 'success';
    });
  } catch {
    // Retry on the next token event or scope refresh; an uncertain upsert still needs cleanup.
    return isCurrent(target) ? 'transient-failure' : 'obsolete';
  }
}

function observePushToStart(target: Registration | null): void {
  startSubscription?.remove();
  const epoch = registerEpoch;
  startSubscription = addPushToStartTokenListener(({ activityPushToStartToken }) => {
    if (epoch !== registerEpoch || (target !== null && !isCurrent(target))) {
      return;
    }
    pushToStartToken = activityPushToStartToken;
    if (target !== null) {
      void registerToken(target, activityPushToStartToken);
    }
  });
}

function getScope(organizationId: string | null, userId: string | null): Registration {
  if (
    scopeRegistration === null ||
    scopeRegistration.organizationId !== organizationId ||
    scopeRegistration.userId !== userId ||
    !isCurrent(scopeRegistration)
  ) {
    registerEpoch += 1;
    detachActivity(observation);
    scopeRegistration = {
      organizationId,
      userId,
      kind: Platform.OS === 'android' ? 'android_ongoing' : 'ios_push_to_start',
      epoch: registerEpoch,
      authEpoch: currentAuthEpoch(),
      token: null,
      registeredToken: null,
      tokens: scopeTokens,
    };
    if (Platform.OS === 'ios') {
      observePushToStart(scopeRegistration);
    }
  }
  return scopeRegistration;
}

async function registerAndroidToken(target: Registration): Promise<void> {
  try {
    if (target.registeredToken !== null || !(await canRegister(target))) {
      return;
    }
    const token = await getDevicePushTokenLazy()();
    if (token !== null) {
      await registerToken(target, token);
    }
  } catch {
    // A failed lookup retries on the next authorized scope refresh.
  }
}

/**
 * The account whose delivery records this teardown retires. The device's active
 * user id names the leaving account only until the account boundary deletes it,
 * so the read starts when the teardown is requested, never inside the token
 * FIFO; a keychain that cannot answer leaves the identities alone rather than
 * attributing them to the wrong account.
 */
async function readRetiringAccount(): Promise<SessionTokenAccount | null> {
  const userId = await chainSave(ACTIVE_USER_ID_KEY, () => readStoredValueSafe(ACTIVE_USER_ID_KEY));
  return userId === null || userId.length === 0 ? null : { userId };
}

function canDeleteForAccount(
  authEpoch: number,
  retiringAccount: SessionTokenAccount | null
): boolean {
  if (!isCurrentAuthEpoch(authEpoch)) {
    return false;
  }
  const activeAccountUserId = getActiveAccountUserId();
  return (
    activeAccountUserId === null ||
    retiringAccount === null ||
    activeAccountUserId === retiringAccount.userId
  );
}

function resolveRetiringAccount(
  includeScope: boolean,
  retiringUserId: string | null | undefined
): Promise<SessionTokenAccount | null> | null {
  if (!includeScope) {
    return null;
  }
  const scopeUserId = scopeRegistration?.userId;
  if (scopeUserId !== undefined && scopeUserId !== null && scopeUserId.length > 0) {
    return Promise.resolve({ userId: scopeUserId });
  }
  if (retiringUserId !== undefined && retiringUserId !== null && retiringUserId.length > 0) {
    return Promise.resolve({ userId: retiringUserId });
  }
  return readRetiringAccount();
}

const delivery: GlanceableDelivery = {
  registerScopeTokens(organizationId, userId) {
    if (isSignOutActive() || (Platform.OS !== 'ios' && Platform.OS !== 'android')) {
      return;
    }
    const target = getScope(organizationId, userId);
    if (Platform.OS === 'android') {
      void registerAndroidToken(target);
    } else if (pushToStartToken !== null) {
      void registerToken(target, pushToStartToken);
    }
  },

  // eslint-disable-next-line max-params -- preserve the existing delivery arguments and pass the sink's stable native handle
  registerTokens(_snapshot, organizationId, userId, instance) {
    if (isSignOutActive()) {
      return;
    }
    delivery.registerScopeTokens(organizationId, userId);
    if (Platform.OS !== 'ios' || scopeRegistration === null) {
      return;
    }
    try {
      const current = instance ?? getActiveAgentsLiveActivity().getInstances().at(-1);
      if (current) {
        void observeActivity({
          observation,
          target: scopeRegistration,
          instance: current,
          onSuperseded: () => {
            delivery.cleanupTokens('activity');
          },
          registerToken,
        });
      }
    } catch {
      // getInstances can throw on unsupported surfaces; the sink owns retry.
    }
  },

  cleanupTokens(lifetime, activityToken) {
    void unregisterActivityTokensAndTombstone(lifetime, activityToken);
  },

  async unregisterTokens(lifetime, activityToken, retiringUserId) {
    const authEpoch = currentAuthEpoch();
    if (lifetime === 'session') {
      // A session card end retires its own token only; the aggregate card keeps its registration.
      return unregisterSessionActivityToken(activityToken, authEpoch);
    }
    const includeScope = lifetime !== 'activity';
    // Capture the in-memory scope owner synchronously before clearing it, and
    // prefer the caller's cached id over the account-boundary key, which
    // sign-out or account switch may already have cleared or overwritten.
    const retiringAccountRead = resolveRetiringAccount(includeScope, retiringUserId);
    const batchActivityTokens = isActivityTokenBatch(activityToken) ? activityToken : null;
    const singleActivityToken = isActivityTokenBatch(activityToken) ? undefined : activityToken;
    let instance = observation.binding?.instance ?? null;
    if (Platform.OS === 'ios' && instance === null && activityToken === undefined) {
      try {
        instance = getActiveAgentsLiveActivity().getInstances().at(-1) ?? null;
      } catch {
        // Recorded tokens remain available when native discovery fails.
      }
    }
    // Read every session card's token before its end drops it.
    const sessionScope = includeScope ? collectSessionScopeTokens() : null;
    if (includeScope) {
      registerEpoch += 1;
      scopeRegistration = null;
      releaseAndroidSessionScope();
      if (Platform.OS === 'ios') {
        if (pushToStartToken !== null) {
          scopeTokens.add(pushToStartToken);
        }
        observePushToStart(null);
      }
    }
    detachActivity(observation);
    const nativeToken =
      batchActivityTokens === null
        ? collectActivityToken(instance, singleActivityToken)
        : Promise.resolve(null);
    const result = await enqueueTokenMutation(async () => {
      const capturedToken = await nativeToken;
      if (capturedToken) {
        activityTokens.add(capturedToken);
      }
      if (batchActivityTokens !== null) {
        const settled = await Promise.allSettled(batchActivityTokens);
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled') {
            const token = outcome.value ?? null;
            if (token !== null && token.length > 0) {
              activityTokens.add(token);
            }
          }
        }
      }
      await sessionScope;
      // Read the sets inside the FIFO so an already-running upsert is included.
      const records = [
        scopeTokens,
        activityTokens,
        sessionActivityTokens,
        androidSessionActivityTokens,
      ];
      /* A row a previous process wrote is named only by its recorded token: the
         sets above are this process's. Without these the teardown reports a
         clean delete and erases the identity of a row it never touched. Only the
         account being torn down is in scope: another account's rows cannot be
         deleted with this account's credentials, and its identities must stay
         able to name them. An account the keychain cannot name leaves every
         identity alone, for a teardown that can. */
      const retiringAccount = await retiringAccountRead;
      const recorded =
        retiringAccount === null ? [] : await readSessionTokenIdentitiesForScope(retiringAccount);
      const recordedScope =
        retiringAccount === null ? [] : await readScopeTokenIdentitiesForAccount(retiringAccount);
      const recordedTokens = [...recorded.flatMap(identity => identity.tokens), ...recordedScope];
      const tokens = unionTokens(
        includeScope ? [...records, new Set(recordedTokens)] : [activityTokens]
      );
      const canContinue = (): boolean => canDeleteForAccount(authEpoch, retiringAccount);
      if (tokens.length === 0) {
        return { ok: true, tokens: [] };
      }
      if (!canContinue()) {
        return { ok: false, tokens };
      }
      // Without a session the delete can only answer 401: keep the tokens for an authorized cleanup.
      const authToken = await readUnregisterAuthToken(authEpoch);
      if (authToken === null) {
        return { ok: false, tokens };
      }
      if (!canContinue()) {
        return { ok: false, tokens };
      }
      const failed = await deleteActivityTokens(tokens, authToken, records, undefined, canContinue);
      if (!canContinue()) {
        return { ok: false, tokens };
      }
      if (retiringAccount !== null) {
        /* Retire only the identities whose rows this delete removed; one whose
           token failed still names a row the next cleanup has to delete. */
        const failedTokens = new Set(failed);
        await retireSessionTokenIdentities(retiringAccount, failedTokens);
        if (includeScope) {
          await retireScopeTokenIdentities(retiringAccount, failedTokens);
        }
      }
      // Keep Android's existing successful-cleanup result contract.
      return {
        ok: failed.length === 0,
        tokens: Platform.OS === 'android' && failed.length === 0 ? tokens : failed,
      };
    });
    return result;
  },
};

if (Platform.OS === 'ios') {
  // Cache early tokens without registering an unauthenticated scope.
  observePushToStart(null);
}
setGlanceableDelivery(delivery);

export function _setGetDevicePushTokenForTests(fn: (() => Promise<string | null>) | null): void {
  getDevicePushTokenForTests = fn;
}

export function _resetDeliveryRegistrationForTests(): void {
  registerEpoch += 1;
  detachActivity(observation);
  scopeRegistration = null;
  scopeTokens.clear();
  activityTokens.clear();
  pushToStartToken = null;
  _resetSessionActivityTokensForTests();
  _resetAndroidSessionTokensForTests();
  _resetSessionTokenIdentityForTests();
  resetTokenMutationQueue();
  _resetUnregisterSessionForTests();
  if (Platform.OS === 'ios') {
    observePushToStart(null);
  }
}
