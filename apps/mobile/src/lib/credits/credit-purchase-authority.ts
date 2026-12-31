import { type Purchase } from 'expo-iap';
import { z } from 'zod';

import { getPurchaseCompletionId } from './use-store-credit-purchase';

/**
 * The purchase request this process is waiting on.
 *
 * The barrier is deliberately in memory. The store SDK's purchase promises and
 * its deferred-transaction bookkeeping die with the app process, so a record
 * written to disk would outlive the state it describes: it would block a later
 * launch (and an unrelated account) for a native request that no longer exists.
 * After a restart the only surviving route for an old charge is the store
 * re-delivering it, which the transaction-deduplicated recovery credits once.
 */
export type CreditPurchaseIntent = {
  readonly id: string;
  readonly productId: string;
  readonly accountToken: string;
  readonly transactionIds: string[];
  dispatched: boolean;
};

/**
 * The native requests this process dispatched whose pooled promise has not
 * settled yet.
 *
 * expo-iap pools its purchase promises: one native result or error settles every
 * pending request in the pool, and its connection cleanup rejects them all with
 * `ServiceDisconnected`. So a captured JavaScript promise says nothing about
 * which request an outcome belongs to unless it is the pool's only member — and
 * a request whose promise already settled says nothing at all about a later one.
 */
const state = {
  intent: null as CreditPurchaseIntent | null,
  sequence: 0,
  unsettledDispatches: new Set<CreditPurchaseIntent>(),
  ambiguousDispatches: new Set<CreditPurchaseIntent>(),
};

const transportDisconnection = z.object({
  code: z.enum([
    'service-disconnected',
    'connection-closed',
    'network-error',
    'service-unavailable',
    'init-connection',
  ]),
});

function isForeignAccountToken(recordAccountToken: string, accountToken: string): boolean {
  return accountToken !== '' && recordAccountToken !== '' && recordAccountToken !== accountToken;
}

function dropForeignIntent(accountToken: string): boolean {
  const droppedIntent =
    state.intent !== null && isForeignAccountToken(state.intent.accountToken, accountToken);
  const foreignDispatch = [...state.unsettledDispatches, ...state.ambiguousDispatches].some(
    record => isForeignAccountToken(record.accountToken, accountToken)
  );
  if (!droppedIntent && !foreignDispatch) {
    return false;
  }
  if (droppedIntent) {
    state.intent = null;
  }
  clearCreditPurchaseDispatches();
  return droppedIntent || foreignDispatch;
}

export function currentCreditPurchaseIntent(): CreditPurchaseIntent | null {
  return state.intent;
}

/**
 * The request this account may inherit, and whether this call dropped one that
 * belonged to another account.
 *
 * Two different non-empty tokens are an account change: the record is dropped
 * and never inherited, so no screen shows another account's barrier and no
 * retry posts its receipts under this token. An empty token is the catalogue
 * still answering and inherits nothing it can contradict.
 */
export function currentCreditPurchaseIntentFor(accountToken: string) {
  const droppedForeign = dropForeignIntent(accountToken);
  return { intent: state.intent, droppedForeign };
}

/**
 * Admits one request for this product. A record from another account is
 * dropped first: the barrier belongs to the account that admitted it, and the
 * same account keeps it across an auth epoch change.
 */
export function admitCreditPurchaseIntent(productId: string, accountToken: string) {
  // A session that did not admit this request never inherits it. The account
  // token is the identity that matters: an empty one means the catalogue has not
  // answered yet and says nothing about whose request this is, while two
  // different non-empty tokens are an account change — a charge that was
  // admitted, or reserved, under the other account.
  dropForeignIntent(accountToken);
  if (state.intent !== null) {
    return { intent: state.intent, created: false };
  }
  state.sequence += 1;
  const admitted: CreditPurchaseIntent = {
    id: `purchase-request-${String(state.sequence)}`,
    productId,
    accountToken,
    transactionIds: [],
    dispatched: false,
  };
  state.intent = admitted;
  return { intent: admitted, created: true };
}

export function ownsCreditPurchaseIntent(record: CreditPurchaseIntent): boolean {
  return state.intent === record;
}

export function matchesCreditPurchaseIntent(record: CreditPurchaseIntent, purchase: Purchase) {
  return record.transactionIds.includes(getPurchaseCompletionId(purchase));
}

export function markCreditPurchaseIntentDispatched(record: CreditPurchaseIntent): void {
  if (state.intent !== record) {
    throw new Error('The purchase admission no longer belongs to this request.');
  }
  record.dispatched = true;
}

export function identifyCreditPurchaseTransaction(
  record: CreditPurchaseIntent,
  purchase: Purchase
): void {
  if (state.intent !== record) {
    return;
  }
  const id = getPurchaseCompletionId(purchase);
  if (!record.transactionIds.includes(id)) {
    record.transactionIds.push(id);
  }
}

export function retireCreditPurchaseIntent(record: CreditPurchaseIntent): void {
  if (state.intent === record) {
    state.intent = null;
  }
}

export function registerCreditPurchaseDispatch(record: CreditPurchaseIntent): void {
  if (!ownsCreditPurchaseIntent(record) || !record.dispatched) {
    throw new Error('The native purchase has no current dispatched admission.');
  }
  state.unsettledDispatches.add(record);
}

/**
 * The pooled promise for this request settled.
 *
 * The SDK settles every pending promise of its pool in the same tick, so an
 * outcome that arrives while more than one request is waiting could belong to
 * any of them. Ambiguity is therefore decided for the whole pool here, before
 * any member leaves it: a member marked ambiguous never becomes attributable
 * again, however small the set gets afterwards.
 */
export function settleCreditPurchaseDispatch(record: CreditPurchaseIntent): void {
  if (state.unsettledDispatches.size > 1) {
    for (const member of state.unsettledDispatches) {
      state.ambiguousDispatches.add(member);
    }
  }
  state.unsettledDispatches.delete(record);
  // The settling record has left the pool, so its own mark can go: the members
  // still waiting keep theirs, and a long session does not grow this set.
  state.ambiguousDispatches.delete(record);
}

/**
 * An outcome belongs to the captured request only when that request is the one
 * dispatched request left waiting: the pool settles them together, so a larger
 * set means the outcome could be any member's.
 */
export function canAttributeNativePurchaseOutcome(record: CreditPurchaseIntent): boolean {
  return (
    record.dispatched &&
    ownsCreditPurchaseIntent(record) &&
    state.unsettledDispatches.size === 1 &&
    state.unsettledDispatches.has(record) &&
    !state.ambiguousDispatches.has(record)
  );
}

/** A store that answered `not-prepared` never reached the store: not a disconnection. */
export function isCreditPurchaseTransportDisconnection(error: unknown): boolean {
  return transportDisconnection.safeParse(error).success;
}

/**
 * The store that was holding our requests is gone or came back. Its pool is
 * empty, so nothing it delivers belongs to a request still waiting there, and
 * the ambiguity its missing answers created no longer describes anything.
 */
export function clearCreditPurchaseDispatches(): void {
  state.unsettledDispatches = new Set<CreditPurchaseIntent>();
  state.ambiguousDispatches = new Set<CreditPurchaseIntent>();
}

export function resetCreditPurchaseIntentForTests(): void {
  state.intent = null;
  state.sequence = 0;
}

export function resetCreditPurchaseAuthorityForTests(): void {
  resetCreditPurchaseIntentForTests();
  clearCreditPurchaseDispatches();
}
