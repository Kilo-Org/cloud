'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import React, { createElement, useEffect, useState } from 'react';

import { useUser } from '@/hooks/useUser';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import {
  IMPACT_ADVOCATE_TOKEN_MAX_TTL_MS,
  IMPACT_ADVOCATE_TOKEN_QUERY_KEY,
  IMPACT_ADVOCATE_TOKEN_URL,
  getImpactAdvocateTokenExpiryMs,
  getImpactAdvocateTokenQueryKey,
  getImpactAdvocateTokenStaleTimeMs,
  isImpactAdvocateTokenExpired,
  type ImpactAdvocateWidgetToken,
} from './ImpactAdvocateReferralCard.utils';

type WidgetToken = ImpactAdvocateWidgetToken;

type WidgetState =
  | { status: 'loading' }
  | { status: 'ready'; token: string; widgetId: string }
  | { status: 'unavailable'; message: string };

type PublishedWidgetToken = {
  token: string;
  widgetId: string;
};

export const IMPACT_ADVOCATE_WIDGET_LOAD_TIMEOUT_MS = 10_000;

export const IMPACT_ADVOCATE_WIDGET_LOAD_TIMEOUT_MESSAGE =
  'Ad blockers or network filters can block the referral widget from loading. Either allow the blocked domains or turn off the ad blocker or network filters to see the referral widget.';

async function getWidgetToken(): Promise<WidgetToken> {
  const response = await fetch(IMPACT_ADVOCATE_TOKEN_URL, {
    method: 'GET',
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
    },
  });

  const payload = (await response.json().catch(() => null)) as {
    token?: string;
    widgetId?: string;
    expiresAt?: string;
    expiresIn?: number;
    error?: string;
  } | null;

  if (!response.ok || !payload?.token || !payload.widgetId) {
    if (response.status === 503) {
      throw new Error(
        'Kilo Pass referral sharing is unavailable right now. Rewards already earned stay pending and apply automatically when eligible.'
      );
    }

    throw new Error(payload?.error ?? 'Referral sharing is temporarily unavailable.');
  }

  return {
    token: payload.token,
    widgetId: payload.widgetId,
    ...(typeof payload.expiresAt === 'string' ? { expiresAt: payload.expiresAt } : {}),
    ...(typeof payload.expiresIn === 'number' && Number.isFinite(payload.expiresIn)
      ? { expiresIn: payload.expiresIn }
      : {}),
  };
}

export function WidgetFallbackContent({ hasTimedOut }: { hasTimedOut: boolean }) {
  if (!hasTimedOut) {
    return <div className="text-muted-foreground text-sm">Loading referral widget…</div>;
  }

  return (
    <div
      className="border-status-warning-border bg-status-warning-surface flex gap-3 rounded-lg border p-4"
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      <AlertTriangle className="text-status-warning-icon mt-0.5 size-4 shrink-0" />
      <div>
        <p className="text-status-warning type-heading">Referral widget did not load</p>
        <p className="text-muted-foreground type-body mt-1">
          {IMPACT_ADVOCATE_WIDGET_LOAD_TIMEOUT_MESSAGE}
        </p>
      </div>
    </div>
  );
}

function ImpactWidgetFallback() {
  const [hasTimedOut, setHasTimedOut] = useState(false);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setHasTimedOut(true);
    }, IMPACT_ADVOCATE_WIDGET_LOAD_TIMEOUT_MS);

    return () => window.clearTimeout(timeoutId);
  }, []);

  return <WidgetFallbackContent hasTimedOut={hasTimedOut} />;
}

export function WidgetContent({ state }: { state: WidgetState }) {
  switch (state.status) {
    case 'loading':
      return (
        <output className="text-muted-foreground block text-sm">Loading referral sharing…</output>
      );
    case 'unavailable':
      return <output className="text-muted-foreground block text-sm">{state.message}</output>;
    case 'ready':
      return (
        <div data-impact-token={state.token ? 'loaded' : 'missing'}>
          {createElement(
            'impact-embed',
            {
              key: state.token,
              widget: state.widgetId,
              className: 'block min-h-52 w-full',
            },
            <ImpactWidgetFallback />
          )}
        </div>
      );
  }
}

function AuthenticatedImpactAdvocateWidget({
  userId,
  userEmail,
}: {
  userId: string;
  userEmail: string;
}) {
  const tokenQuery = useQuery({
    queryKey: getImpactAdvocateTokenQueryKey(userId, userEmail),
    queryFn: getWidgetToken,
    // Reuse the token until shortly before the server-issued expiry, with the JWT `exp` as a
    // fallback. Unknown expiry fails closed to 0 so it is never over-cached. Measure from
    // `dataUpdatedAt` because TanStack Query adds `staleTime` to it when checking staleness.
    staleTime: query =>
      getImpactAdvocateTokenStaleTimeMs(
        query.state.data,
        query.state.dataUpdatedAt > 0 ? query.state.dataUpdatedAt : Date.now()
      ),
    gcTime: IMPACT_ADVOCATE_TOKEN_MAX_TTL_MS,
    retry: false,
  });

  // A token can expire while the widget is unmounted yet still sit in the query cache until
  // `gcTime` elapses. Anchor expiry to when the token was cached and never serve expired data.
  const cachedAtMs = tokenQuery.dataUpdatedAt > 0 ? tokenQuery.dataUpdatedAt : Date.now();
  const tokenData = !tokenQuery.isPending && !tokenQuery.isError ? tokenQuery.data : null;
  const tokenExpiryMs = tokenData ? getImpactAdvocateTokenExpiryMs(tokenData, cachedAtMs) : null;
  // A token can expire while the widget is mounted without a query update, so schedule a
  // follow-up render at its expiry. The cached expiry identifies the token whose timer fired.
  const [expiredTokenExpiryMs, setExpiredTokenExpiryMs] = useState<number | null>(null);
  useEffect(() => {
    if (tokenExpiryMs === null) return;
    const delayMs = tokenExpiryMs - Date.now();
    if (delayMs <= 0) return;
    const timeoutId = window.setTimeout(() => {
      setExpiredTokenExpiryMs(tokenExpiryMs);
    }, delayMs);
    return () => window.clearTimeout(timeoutId);
  }, [tokenExpiryMs]);

  const tokenExpired =
    tokenQuery.data && tokenExpiryMs !== null
      ? tokenExpiryMs === expiredTokenExpiryMs ||
        isImpactAdvocateTokenExpired(tokenQuery.data, Date.now(), cachedAtMs)
      : false;
  const readyToken = tokenData && !tokenExpired ? tokenData : null;
  const activeToken = readyToken?.token ?? null;
  const activeWidgetId = readyToken?.widgetId ?? null;
  const [publishedToken, setPublishedToken] = useState<PublishedWidgetToken | null>(null);

  // Publish the active token before rendering the embed that consumes it. The embed mounts only
  // after the render triggered by `setPublishedToken`, so window.impactToken already holds the
  // matching token when <impact-embed> is created. Cleanup only removes a token this effect owns.
  useEffect(() => {
    if (activeToken === null || activeWidgetId === null) {
      setPublishedToken(null);
      return;
    }

    window.impactToken = activeToken;
    setPublishedToken({ token: activeToken, widgetId: activeWidgetId });

    return () => {
      if (window.impactToken === activeToken) {
        delete window.impactToken;
      }
    };
  }, [activeToken, activeWidgetId]);

  const readyTokenMatchesPublished =
    readyToken !== null &&
    publishedToken !== null &&
    publishedToken.token === readyToken.token &&
    publishedToken.widgetId === readyToken.widgetId;

  const state: WidgetState = tokenQuery.isPending
    ? { status: 'loading' }
    : tokenQuery.isError
      ? {
          status: 'unavailable',
          message:
            tokenQuery.error instanceof Error
              ? tokenQuery.error.message
              : 'Failed to load referral sharing.',
        }
      : readyToken === null || !readyTokenMatchesPublished
        ? { status: 'loading' }
        : { status: 'ready', token: readyToken.token, widgetId: readyToken.widgetId };

  return (
    <div className="w-full">
      <WidgetContent state={state} />
    </div>
  );
}

export function ImpactAdvocateReferralWidget() {
  const queryClient = useQueryClient();
  const { data: user } = useUser();
  const userId = typeof user?.id === 'string' && user.id.length > 0 ? user.id : null;
  const userEmail =
    typeof user?.google_user_email === 'string' && user.google_user_email.length > 0
      ? user.google_user_email
      : null;
  const identityKey = userId !== null && userEmail !== null ? `${userId}\u0000${userEmail}` : null;
  const [signedOutIdentity, setSignedOutIdentity] = useState<string | null>(null);

  if (identityKey === null && signedOutIdentity !== null) {
    setSignedOutIdentity(null);
  }

  const hasIdentity = identityKey !== null;
  const identitySignedOut = hasIdentity && signedOutIdentity === identityKey;

  // Keep at most one user's token cached. A new identity prunes previous users immediately;
  // losing the identity (sign-out) removes every token entry.
  useEffect(() => {
    const cachedTokenQueries = queryClient
      .getQueryCache()
      .findAll({ queryKey: [IMPACT_ADVOCATE_TOKEN_QUERY_KEY] });
    for (const query of cachedTokenQueries) {
      if (hasIdentity && query.queryKey[1] === userId && query.queryKey[2] === userEmail) {
        continue;
      }
      void queryClient.cancelQueries({ queryKey: query.queryKey, exact: true });
      queryClient.removeQueries({ queryKey: query.queryKey, exact: true });
    }
    if (!hasIdentity) {
      delete window.impactToken;
    }
  }, [queryClient, hasIdentity, userId, userEmail]);

  // A peer tab's confirmed sign-out reaches this tab as a storage notice. Drop the cached token
  // and stop using it immediately, before the session provider re-validates the identity.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      if (identityKey !== null) {
        setSignedOutIdentity(identityKey);
      }
      void queryClient.cancelQueries({ queryKey: [IMPACT_ADVOCATE_TOKEN_QUERY_KEY] });
      queryClient.removeQueries({ queryKey: [IMPACT_ADVOCATE_TOKEN_QUERY_KEY] });
      delete window.impactToken;
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [identityKey, queryClient]);

  if (userId === null || userEmail === null || identitySignedOut) {
    return (
      <div className="w-full">
        <WidgetContent state={{ status: 'loading' }} />
      </div>
    );
  }

  return <AuthenticatedImpactAdvocateWidget userId={userId} userEmail={userEmail} />;
}
