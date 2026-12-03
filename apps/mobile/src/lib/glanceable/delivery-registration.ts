/* eslint-disable max-lines -- activity token publishers and reconnect retirement share one owner and mutation queue */
import { Platform } from 'react-native';

import { addPushToStartTokenListener } from 'expo-widgets';

import { getActiveAgentsLiveActivity } from '@/glanceable-ios/active-agents-live-activity';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { MOBILE_USES_UTS } from '@/lib/auth/token-issuer';
import { backgroundDeliveryOwner, type DeliveryOwner } from '@/lib/auth/delivery-versions';
import { unregisterActivityTokensAndTombstone } from '@/lib/auth/logout-cleanup';
import {
  attemptLogoutReconciliation,
  awaitLogoutReconciliationSettled,
  hasPendingActivityUnregister,
} from '@/lib/auth/logout-reconciliation';
import { readStoredValueSafe } from '@/lib/auth/secure-store-value';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';
import { trpcClient } from '@/lib/trpc';

import {
  collectActivityToken,
  detachActivity,
  emptyActivityObservation,
  observeActivity,
} from './delivery-activity-observation';
import { type Registration } from './delivery-registration-types';

import {
  _resetSessionActivityTokensForTests,
  collectSessionScopeTokens,
  sessionActivityTokens,
  unregisterSessionActivityToken,
} from './session-activity-tokens';
import {
  _resetAndroidSessionTokensForTests,
  androidSessionActivityTokens,
} from './session-activity-tokens-android';
import {
  _resetSessionTokenIdentityForTests,
  readSessionTokenIdentitiesForScope,
  rememberSessionTokenIdentity,
  retireSessionTokenIdentities,
  scopeIdentityKey,
  type SessionTokenAccount,
} from './session-token-identity';
import {
  activityUpsertsPaused,
  enqueueTokenMutation,
  resetTokenMutationQueue,
} from './token-mutation-queue';
import {
  assertActivityRetirementCurrent,
  rememberActivityRecovery,
  retireReconnectActivityTokens,
} from './reconnect-activity-retirement';
import {
  _resetUnregisterSessionForTests,
  deleteActivityTokens,
  unionTokens,
} from './unregister-session';
import { canRegisterActivityTokenKind } from './live-activity-switch';
import {
  type GlanceableActivity,
  type GlanceableDelivery,
  type ReconnectActivityRetirement,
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

async function registerToken(target: Registration, token: string): Promise<void> {
  if (!isCurrent(target) || !token || !canRegisterActivityTokenKind(target.kind)) {
    return;
  }
  target.token = token;
  if (target.registeredToken === token) {
    return;
  }
  try {
    if (!(await canRegister(target))) {
      return;
    }
    await enqueueTokenMutation(async () => {
      if (
        activityUpsertsPaused(target.authEpoch) ||
        !isCurrent(target) ||
        target.token !== token ||
        target.registeredToken === token
      ) {
        return;
      }
      target.tokens.add(token);
      if (MOBILE_USES_UTS && target.kind !== 'ios_activity' && target.userId !== null) {
        // A restarted process knows the scope's row only by this durable record.
        rememberSessionTokenIdentity(
          scopeIdentityKey(target.kind),
          { userId: target.userId, organizationId: target.organizationId },
          token
        );
      }
      await trpcClient.user.registerActivityToken.mutate({
        token,
        kind: target.kind,
        platform: target.kind === 'android_ongoing' ? 'android' : 'ios',
        organizationId: target.organizationId,
      });
      target.registeredToken = token;
    });
  } catch {
    // Retry on the next token event or scope refresh; an uncertain upsert still needs cleanup.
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
 * The account whose delivery records this teardown retires: a managed session
 * names the owner the teardown captured when it started. The device's active
 * user id still names the leaving account while the teardown runs (it is
 * deleted later in the same sign-out); a keychain that cannot answer leaves the
 * identities alone rather than attributing them to the wrong account.
 */
async function readRetiringAccount(
  owner: DeliveryOwner | null
): Promise<SessionTokenAccount | null> {
  if (MOBILE_USES_UTS) {
    return owner === null ? null : { userId: owner.userId };
  }
  const userId = await readStoredValueSafe(ACTIVE_USER_ID_KEY);
  return userId === null || userId.length === 0 ? null : { userId };
}

const delivery: GlanceableDelivery = {
  registerScopeTokens(organizationId, userId) {
    if (activityUpsertsPaused(currentAuthEpoch())) {
      return;
    }
    if (Platform.OS !== 'ios' && Platform.OS !== 'android') {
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
    registerCurrentActivity(organizationId, userId, instance);
  },

  cleanupTokens(lifetime, activityToken) {
    if (activityUpsertsPaused(currentAuthEpoch())) {
      return;
    }
    void unregisterActivityTokensAndTombstone(lifetime, activityToken);
  },

  async unregisterTokens(lifetime, activityToken, reconnect) {
    const authEpoch = currentAuthEpoch();
    if (lifetime === 'session') {
      // A session card end retires its own token only; the aggregate card keeps its registration.
      return unregisterSessionActivityToken(activityToken);
    }
    // The account this teardown retires for, captured before any token or
    // identity read: the signed-in account, or a cold process's stored grant.
    // A reconnect retirement carries its own owner.
    const ownerRead =
      MOBILE_USES_UTS && reconnect === undefined
        ? backgroundDeliveryOwner()
        : Promise.resolve(null);
    const includeScope = lifetime !== 'activity';
    let instance = observation.binding?.instance ?? null;
    if (Platform.OS === 'ios' && instance === null && activityToken === undefined) {
      try {
        instance = getActiveAgentsLiveActivity().getInstances().at(-1) ?? null;
      } catch {
        // Recorded tokens remain available when native discovery fails.
      }
    }
    const recovery =
      reconnect === undefined
        ? undefined
        : {
            attempt: reconnect,
            dispatched: prepareActivityReconnect(reconnect),
          };
    // Read every session card's token before its end drops it.
    const sessionScope = includeScope ? collectSessionScopeTokens() : null;
    if (includeScope) {
      registerEpoch += 1;
      scopeRegistration = null;
      if (Platform.OS === 'ios') {
        if (pushToStartToken !== null) {
          scopeTokens.add(pushToStartToken);
        }
        observePushToStart(null);
      }
    }
    detachActivity(observation);
    const nativeToken = collectActivityToken(instance, activityToken);
    const result = await enqueueTokenMutation(async () => {
      if (recovery) {
        assertActivityRetirementCurrent(recovery.attempt);
      }
      if (!isCurrentAuthEpoch(authEpoch)) {
        return { ok: true, tokens: [] };
      }
      const owner = await ownerRead;
      const capturedToken = await nativeToken;
      if (capturedToken) {
        activityTokens.add(capturedToken);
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
      const retiringAccount = includeScope
        ? (reconnect ?? (await readRetiringAccount(owner)))
        : null;
      const recorded =
        retiringAccount === null ? [] : await readSessionTokenIdentitiesForScope(retiringAccount);
      const tokens = unionTokens(
        includeScope
          ? [...records, new Set(recorded.flatMap(identity => identity.tokens))]
          : [activityTokens]
      );
      if (recovery) {
        await retireReconnectActivityTokens(tokens, recovery.attempt, recovery.dispatched);
        return { ok: true, tokens: [] };
      }
      const failed = await deleteActivityTokens(tokens, records, { owner });
      if (retiringAccount !== null) {
        /* Retire only the identities whose rows this delete removed; one whose
           token failed still names a row the next cleanup has to delete. */
        retireSessionTokenIdentities(retiringAccount, new Set(failed));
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

function registerCurrentActivity(
  organizationId: string | null,
  userId: string | null,
  instance?: GlanceableActivity
): void {
  if (activityUpsertsPaused(currentAuthEpoch())) {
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
    // Native discovery can fail; the sink owns retry.
  }
}

function prepareActivityReconnect(reconnect: ReconnectActivityRetirement): Set<string> {
  assertActivityRetirementCurrent(reconnect);
  return rememberActivityRecovery(reconnect, registerCurrentActivity);
}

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
