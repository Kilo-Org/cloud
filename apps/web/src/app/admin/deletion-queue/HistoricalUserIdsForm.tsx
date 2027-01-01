'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import { useMutation } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import Link from 'next/link';
import { toast } from 'sonner';
import type { RootRouter } from '@/routers/root-router';
import { useTRPC } from '@/lib/trpc/utils';
import { useRetireSecretDrafts } from '@/components/auth/useRetireSecretDrafts';
import {
  USER_DELETION_HISTORICAL_MAX_BATCH_SIZE,
  USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { humanizeToken, parseHistoricalDeletionUserIds } from './deletion-queue-format';

type HistoricalResults =
  inferRouterOutputs<RootRouter>['admin']['userDeletionQueue']['previewHistoricalUsers'];
export type HistoricalResult = HistoricalResults[number];

const PREVIEW_CACHE_MAX_ENTRIES = 500;
const PREVIEW_CACHE_TTL_MS = 60_000;

export class HistoricalPreviewCache {
  private entries = new Map<string, { result: HistoricalResult; expiresAt: number }>();

  get(userId: string, now = Date.now()): HistoricalResult | undefined {
    const entry = this.entries.get(userId);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(userId);
      return undefined;
    }
    this.entries.delete(userId);
    this.entries.set(userId, entry);
    return entry.result;
  }

  set(userId: string, result: HistoricalResult, now = Date.now()): void {
    if (result.status === 'failed') {
      this.entries.delete(userId);
      return;
    }
    this.entries.delete(userId);
    this.entries.set(userId, { result, expiresAt: now + PREVIEW_CACHE_TTL_MS });
    while (this.entries.size > PREVIEW_CACHE_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

function sameUserIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((userId, index) => userId === right[index]);
}

const REFUSAL_LABELS: Record<string, string> = {
  active_admin_required: 'An active administrator is required.',
  user_not_found: 'User ID not found.',
  not_canonical_soft_deleted_user: 'This is not a recognized soft-deleted account.',
  protected_bot: 'Bot accounts are excluded.',
  invalid_deletion_timestamp: 'The original deletion date could not be verified.',
  active_deletion_request: 'Another deletion request is already active.',
  live_subscription: 'Cancel the live subscription before queueing cleanup.',
};

function resultLabel(result: HistoricalResults[number]): string {
  switch (result.status) {
    case 'eligible':
      return 'Ready to queue';
    case 'enqueued':
      return 'Queued';
    case 'existing':
      return `Existing request: ${humanizeToken(result.requestStatus).toLowerCase()}`;
    case 'refused':
      return REFUSAL_LABELS[result.code] ?? humanizeToken(result.code);
    case 'failed':
      return 'Could not confirm the result. Retry the check before submitting again.';
  }
}

export function HistoricalUserIdsForm({
  onSubmitted,
  onSubmittingChange,
}: {
  onSubmitted: () => void;
  onSubmittingChange: (submitting: boolean) => void;
}) {
  const trpc = useTRPC();
  const [text, setText] = useState('');
  const [results, setResults] = useState<HistoricalResults | null>(null);
  const [previewRetry, setPreviewRetry] = useState(0);
  const [signedOut, setSignedOut] = useState(false);
  const signedOutRef = useRef(false);
  const previewVersion = useRef(0);
  const submittingRef = useRef(false);
  const userIds = useMemo(() => parseHistoricalDeletionUserIds(text), [text]);
  const userIdsKey = JSON.stringify(userIds);
  const previewCache = useRef<HistoricalPreviewCache | null>(null);
  if (!previewCache.current) previewCache.current = new HistoricalPreviewCache();
  const preview = useMutation(
    trpc.admin.userDeletionQueue.previewHistoricalUsers.mutationOptions()
  );
  const previewMutateAsync = preview.mutateAsync;
  const submit = useMutation(trpc.admin.userDeletionQueue.submitHistoricalUsers.mutationOptions());
  const busy = preview.isPending || submit.isPending;
  const eligibleIds =
    results?.filter(result => result.status === 'eligible').map(result => result.userId) ?? [];
  const maxUserIdLength = USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH.toLocaleString('en-US');
  const inputError =
    userIds.length > USER_DELETION_HISTORICAL_MAX_BATCH_SIZE
      ? `Paste no more than ${USER_DELETION_HISTORICAL_MAX_BATCH_SIZE} unique user IDs at a time.`
      : userIds.some(userId => userId.length > USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH)
        ? `Each user ID must be at most ${maxUserIdLength} characters.`
        : null;
  const error = inputError ?? preview.error?.message ?? submit.error?.message;
  const canRetryPreview =
    preview.isError || submit.isError || results?.some(result => result.status === 'failed');

  useRetireSecretDrafts(() => {
    previewVersion.current += 1;
    previewCache.current?.clear();
    setText('');
    setResults(null);
    setPreviewRetry(0);
    preview.reset();
    submit.reset();
    if (submittingRef.current) {
      submittingRef.current = false;
      onSubmittingChange(false);
    }
  });

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      signedOutRef.current = true;
      setSignedOut(true);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    if (signedOut || userIds.length === 0 || inputError) return;
    const initialCache = previewCache.current;
    if (!initialCache) return;
    const cachedImmediately: HistoricalResult[] = [];
    for (const userId of userIds) {
      const cached = initialCache.get(userId);
      if (!cached) break;
      cachedImmediately.push(cached);
    }
    if (cachedImmediately.length === userIds.length) {
      setResults(cachedImmediately);
      return;
    }
    let cancelled = false;
    const version = previewVersion.current;
    const handle = window.setTimeout(() => {
      if (cancelled || version !== previewVersion.current) return;
      const cache = previewCache.current;
      if (!cache) return;
      const cachedResults = new Map<string, HistoricalResult>();
      const missingUserIds: string[] = [];
      const missingSeen = new Set<string>();
      for (const userId of userIds) {
        const cached = cache.get(userId);
        if (cached) {
          cachedResults.set(userId, cached);
        } else if (!missingSeen.has(userId)) {
          missingSeen.add(userId);
          missingUserIds.push(userId);
        }
      }
      if (missingUserIds.length === 0) {
        setResults(
          userIds.map(userId => cachedResults.get(userId) ?? { userId, status: 'failed' as const })
        );
        return;
      }
      void previewMutateAsync({ userIds: missingUserIds })
        .then(freshResults => {
          if (cancelled || version !== previewVersion.current) return;
          const freshByUserId = new Map(freshResults.map(result => [result.userId, result]));
          for (const result of freshResults) cache.set(result.userId, result);
          const mergedResults = userIds.map(userId => {
            const fresh = freshByUserId.get(userId);
            if (fresh) return fresh;
            return cachedResults.get(userId) ?? { userId, status: 'failed' as const };
          });
          setResults(mergedResults);
        })
        .catch(() => {
          if (!cancelled && version === previewVersion.current) setResults(null);
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [inputError, previewMutateAsync, previewRetry, signedOut, userIdsKey]);

  if (signedOut) {
    return null;
  }

  return (
    <div className="flex flex-col gap-4">
      <Alert>
        <AlertTitle>User-ID cleanup only — no notifications</AlertTitle>
        <AlertDescription>
          Runs KiloClaw teardown, CLI v1/v2 deletion, usage-prompt cleanup, and Cloud anonymization
          for soft-deleted accounts. PostHog persons, events, and recordings are deleted only on an
          exact user-ID match. PostHog is skipped if no person matches. Email-based provider lookups
          are excluded. No email or Pylon reply will be sent.
        </AlertDescription>
      </Alert>
      <div className="flex flex-col gap-2">
        <Label htmlFor="historical-deletion-user-ids">User IDs</Label>
        <Textarea
          id="historical-deletion-user-ids"
          value={text}
          onChange={event => {
            const nextText = event.target.value;
            if (sameUserIds(parseHistoricalDeletionUserIds(nextText), userIds)) {
              setText(nextText);
              return;
            }
            previewVersion.current += 1;
            setText(nextText);
            setResults(null);
            preview.reset();
            submit.reset();
          }}
          disabled={submit.isPending}
          aria-describedby="historical-deletion-help historical-deletion-error"
          aria-invalid={Boolean(error)}
          className="min-h-36 font-mono"
          placeholder="One user ID per line"
        />
        <p id="historical-deletion-help" className="text-muted-foreground text-xs">
          Up to {USER_DELETION_HISTORICAL_MAX_BATCH_SIZE} IDs, checked automatically. Duplicate
          lines are ignored; IDs remain case-sensitive.
        </p>
        <p id="historical-deletion-error" className="text-destructive text-sm" role="alert">
          {error}
        </p>
      </div>
      <div aria-live="polite" aria-busy={busy}>
        {preview.isPending ? (
          <p className="text-muted-foreground text-sm">Checking user IDs…</p>
        ) : null}
        {results ? (
          <div className="space-y-2 text-sm">
            <p className="font-medium">
              {submit.isSuccess
                ? 'Queue results'
                : `Ready to queue: ${eligibleIds.length} of ${results.length}`}
            </p>
            <ul className="max-h-52 space-y-2 overflow-y-auto">
              {results.map(result => (
                <li key={result.userId} className="flex flex-col gap-0.5">
                  <span className="font-mono text-xs break-all">{result.userId}</span>
                  <span
                    className={
                      result.status === 'refused' || result.status === 'failed'
                        ? 'text-status-warning'
                        : 'text-muted-foreground'
                    }
                  >
                    {resultLabel(result)}
                  </span>
                  {'requestId' in result && result.requestId ? (
                    submit.isPending ? (
                      <span aria-disabled="true" className="text-muted-foreground text-xs">
                        View request
                      </span>
                    ) : (
                      <Link
                        href={`/admin/deletion-queue/${encodeURIComponent(result.requestId)}`}
                        className="text-link hover:text-link-hover text-xs underline"
                      >
                        View request
                      </Link>
                    )
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      <p className="text-muted-foreground text-xs">
        Confirming permanently removes remaining data. Enqueued cleanup cannot be cancelled.
      </p>
      <DialogFooter className="gap-2">
        {canRetryPreview ? (
          <Button
            type="button"
            variant="secondary"
            disabled={busy || userIds.length === 0 || Boolean(inputError)}
            onClick={() => {
              if (signedOutRef.current) return;
              previewCache.current?.clear();
              previewVersion.current += 1;
              setResults(null);
              preview.reset();
              submit.reset();
              setPreviewRetry(retry => retry + 1);
            }}
          >
            Retry check
          </Button>
        ) : null}
        <Button
          type="button"
          disabled={busy || eligibleIds.length === 0 || Boolean(inputError)}
          onClick={async () => {
            if (signedOutRef.current) return;
            previewCache.current?.clear();
            previewVersion.current += 1;
            const version = previewVersion.current;
            submittingRef.current = true;
            onSubmittingChange(true);
            try {
              const outcomes = await submit.mutateAsync({ userIds: eligibleIds });
              if (version !== previewVersion.current || signedOutRef.current) return;
              const allResults =
                results?.map(
                  result => outcomes.find(outcome => outcome.userId === result.userId) ?? result
                ) ?? outcomes;
              setResults(allResults);
              onSubmitted();
              if (
                outcomes.some(result => result.status === 'refused' || result.status === 'failed')
              ) {
                toast.error('Some users could not be queued. Review the results.');
              } else {
                const queued = outcomes.filter(result => result.status === 'enqueued').length;
                toast.success(`${queued} requests queued. No notifications will be sent.`);
              }
            } catch {
              if (version !== previewVersion.current || signedOutRef.current) return;
              setResults(null);
            } finally {
              if (version === previewVersion.current && !signedOutRef.current) {
                submittingRef.current = false;
                onSubmittingChange(false);
              }
            }
          }}
        >
          {submit.isPending ? 'Queueing…' : 'Confirm ID-only cleanup'}
        </Button>
      </DialogFooter>
    </div>
  );
}
