// The in-app confirmation an externally requested `StartAgent` waits on.
//
// The dispatcher owns the gate (active and unlocked) and this store owns the
// request the mounted host draws. Keeping the request outside React lets the
// dispatch path stay non-React, while the host can hide or dismiss the surface
// when the app relocks.

import { useSyncExternalStore } from 'react';

import { i18n } from '@/i18n';
import { isAppUnlocked } from '@/lib/app-lock-state';

/** The fields of a `StartAgent` input the confirmation displays. */
export type StartConfirmationInput = {
  prompt: string;
  repository?: string;
  sessionId?: string;
};

/** One confirmation the mounted host has still to show. */
export type AppActionStartConfirmRequest = {
  id: number;
  input: StartConfirmationInput;
  /** The request was cancelled by a relock and its surface is dismissing. */
  dismissed: boolean;
};

/**
 * The prompt as one line and whole: the confirmation shows exactly the text the
 * run sends, so the body scrolls rather than hiding a tail.
 */
function displayPrompt(prompt: string): string {
  return prompt.replaceAll(/\s+/g, ' ').trim();
}

/** The repository the confirmation names: the request's, or the fallback. */
function displayRepository(repository: string | undefined): string {
  const named = repository?.trim();
  if (named === undefined || named.length === 0) {
    return i18n.t('appActions.start.confirmMostRecentRepository');
  }
  return named;
}

/** The localized title and body the confirmation surface shows. */
export type StartConfirmationCopy = { title: string; message: string };

export function startConfirmationCopy(input: StartConfirmationInput): StartConfirmationCopy {
  const message = i18n.t('appActions.start.confirmMessage', {
    prompt: displayPrompt(input.prompt),
    repository: displayRepository(input.repository),
  });
  const session = input.sessionId?.trim();
  return {
    title: i18n.t('appActions.start.confirmTitle'),
    message:
      session === undefined || session.length === 0
        ? message
        : `${message}\n\n${i18n.t('agentChat.session.title')}: ${session}`,
  };
}

// The module-level store. Requests leave when answered or once a dismissed
// request's surface reports, so the head keeps its identity while nothing
// changes — the `useSyncExternalStore` identity contract.
let requests: readonly AppActionStartConfirmRequest[] = [];
let nextRequestId = 1;
// Without a host a confirmation is refused instead of waiting forever.
let hostMounted = false;
const listeners = new Set<() => void>();
// The resolver each pending request is waiting on, keyed by its id.
const settleCallbacks = new Map<number, (confirmed: boolean) => void>();

/** `useSyncExternalStore` getSnapshot. Stable while the head is unchanged. */
export function getAppActionStartConfirmRequest(): AppActionStartConfirmRequest | undefined {
  return requests[0];
}

/** `useSyncExternalStore` subscribe for the mounted confirmation host. */
export function subscribeAppActionStartConfirm(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The oldest request still waiting for an answer, or none. */
export function useAppActionStartConfirmRequest(): AppActionStartConfirmRequest | undefined {
  return useSyncExternalStore(subscribeAppActionStartConfirm, getAppActionStartConfirmRequest);
}

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

/** Records whether a host is mounted; the host owns the flag from its effect. */
export function setAppActionStartConfirmHostMounted(mounted: boolean): void {
  hostMounted = mounted;
}

/**
 * Enqueues a confirmation and returns its id, or `null` when no host is mounted
 * to draw it. The waiting caller is registered before the request is
 * published, so a listener that answers during the publish still settles it.
 */
export function requestAppActionStartConfirm(
  input: StartConfirmationInput,
  answer: (confirmed: boolean) => void
): number | null {
  if (!hostMounted) {
    return null;
  }
  const id = nextRequestId;
  nextRequestId += 1;
  settleCallbacks.set(id, answer);
  requests = [...requests, { id, input, dismissed: false }];
  notify();
  return id;
}

function settle(id: number, confirmed: boolean): void {
  const settleRequest = settleCallbacks.get(id);
  if (settleRequest === undefined) {
    return;
  }
  settleCallbacks.delete(id);
  settleRequest(confirmed);
}

/**
 * Delivers the answer a confirmation surface reports for the request with
 * this id. A request still waiting is settled once and removed. A delivered
 * answer for a dismissed request removes it from the queue instead: its
 * resolver was already settled false by the relock, and no surface is left to
 * dismiss the entry again. A positive answer settles true only while the app
 * is still unlocked: the lock can close before the host's dismissal effect
 * runs, and the confirmation must not approve a run behind the lock scene.
 */
export function answerAppActionStartConfirm(id: number, confirmed: boolean): void {
  const request = requests.find(item => item.id === id);
  if (request === undefined) {
    return;
  }
  if (request.dismissed) {
    forgetAppActionStartConfirm(id);
    return;
  }
  requests = requests.filter(item => item.id !== id);
  notify();
  settle(id, confirmed && isAppUnlocked());
}

/** Removes a dismissed request after its surface reported the dismissal. */
function forgetAppActionStartConfirm(id: number): void {
  if (!requests.some(item => item.id === id)) {
    return;
  }
  requests = requests.filter(item => item.id !== id);
  notify();
}

/**
 * Cancels every waiting confirmation when the app leaves the unlocked state.
 * The head keeps its place with `dismissed` set so the native surface can
 * finish dismissing instead of being pulled out mid-presentation; queued
 * requests were never drawn and leave the queue outright. Every waiting caller
 * resolves false at once so the dispatcher stops immediately.
 */
export function cancelPendingAppActionStartConfirms(): void {
  if (requests.length === 0) {
    return;
  }
  const [head, ...queued] = requests;
  if (head === undefined) {
    return;
  }
  const pendingAnswers: ((confirmed: boolean) => void)[] = [];
  if (!head.dismissed) {
    const resolveHead = settleCallbacks.get(head.id);
    settleCallbacks.delete(head.id);
    if (resolveHead !== undefined) {
      pendingAnswers.push(resolveHead);
    }
  }
  for (const request of queued) {
    const resolve = settleCallbacks.get(request.id);
    settleCallbacks.delete(request.id);
    if (resolve !== undefined) {
      pendingAnswers.push(resolve);
    }
  }
  const headChanged = !head.dismissed;
  requests = headChanged ? [{ ...head, dismissed: true }] : [head];
  if (headChanged || queued.length > 0) {
    notify();
  }
  for (const resolve of pendingAnswers) {
    resolve(false);
  }
}

/**
 * Settles everything still waiting. The host calls this as it tears down, so a
 * caller never waits on a confirmation that can no longer appear.
 */
export function settleAllAppActionStartConfirms(confirmed: boolean): void {
  const pending = [...settleCallbacks.values()];
  settleCallbacks.clear();
  requests = [];
  notify();
  for (const settleRequest of pending) {
    settleRequest(confirmed);
  }
}
