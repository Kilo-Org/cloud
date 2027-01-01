// S8 merge section. The orchestrator mounts this at the
// `{/* S8 merge section mounts here */}` slot inside `PrReviewOverview`.
// It owns:
//   - the bounded mergeability-polling effect (~3s × 10 → ~30s)
//   - the terminal / blocked / mergeable / auto-merge branching
//   - the open-sheet affordance (the orchestrator wires the route)
//
// The sheet content lives in `pr-merge-sheet.tsx`; the rendering
// sub-components live in `pr-merge-section-parts.tsx` to keep this file
// under the repo's 300-line limit.

import { type Href, useRouter } from 'expo-router';
import { GitMerge } from '@/components/ui/icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  type AllowedMergeMethod,
  defaultMergeMethodFor,
  getMergeabilityStatus,
  type PrMergeMethod,
  type PrOverviewDto,
} from '@/lib/pr-review/merge/merge-blocked-reasons';
import { useMergeBlockedReasons } from '@/lib/pr-review/merge/use-merge-blocked-reasons';
import {
  useDisableAutoMergeMutation,
  useUpdateBranchMutation,
} from '@/lib/pr-review/merge/use-pr-merge-mutations';
import { githubPrRef, type ProviderPrTriple } from '@/lib/pr-review/provider-pr-ref';
import {
  AutoMergeEnabledBanner,
  BlockedPanel,
  ClosedChip,
  MergeabilityCheckingRow,
  MergeabilityTimedOutRow,
} from '@/components/pr-review/merge/pr-merge-section-parts';

type PrMergeSectionProps = Readonly<{
  owner: string;
  repo: string;
  overview: PrOverviewDto;
  /** Overview query refetch; used for both bounded polling and post-mutation refresh. */
  onRefetch: () => Promise<void>;
  isRefetching: boolean;
}>;

const MERGEABILITY_POLL_INTERVAL_MS = 3000;
const MERGEABILITY_POLL_MAX_TICKS = 10;

// Consume a rejecting promise from a timer/event handler. The mutation hooks
// surface failures via their `onError` toast and the query surfaces its own
// error state, so we only need to prevent an unhandled promise rejection here.
function ignoreRejection(promise: Promise<unknown>): void {
  void (async () => {
    try {
      await promise;
    } catch {
      /* handled by the hook's onError toast / query error state */
    }
  })();
}

function mergeSheetHref(
  args: ProviderPrTriple & {
    mode: 'merge' | 'enable-auto-merge';
    method: PrMergeMethod;
    expectedHeadSha: string;
  }
): Href {
  return {
    pathname: '/(app)/pr-review/[owner]/[repo]/[number]/merge',
    params: {
      owner: args.owner,
      repo: args.repo,
      number: String(args.number),
      mode: args.mode,
      method: args.method,
      ...(args.expectedHeadSha ? { expectedHeadSha: args.expectedHeadSha } : {}),
    },
  };
}

export function PrMergeSection({
  owner,
  repo,
  overview,
  onRefetch,
  isRefetching,
}: PrMergeSectionProps) {
  const router = useRouter();
  const colors = useThemeColors();
  const { t } = useTranslation();
  const status = getMergeabilityStatus(overview);
  const { reasons } = useMergeBlockedReasons(overview, {
    owner,
    repo,
    number: overview.number,
  });

  // Bounded polling for the brief window after GitHub queues a
  // mergeability re-check. Poll up to N ticks, then surface a retryable row.
  // Each next tick is scheduled only after the previous refetch settles, so a
  // slow overview request is not cancelled and restarted by an overlapping
  // tick. The pending timer is cleared on unmount AND on every status
  // transition away from 'unknown'.
  const onRefetchRef = useRef(onRefetch);
  onRefetchRef.current = onRefetch;
  const [hasTimedOut, setHasTimedOut] = useState(false);

  useEffect(() => {
    setHasTimedOut(false);
    if (status !== 'unknown') {
      return undefined;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ticks = 0;

    // The timer outlives any one render, so it reads the callback through a ref
    // updated every render: the orchestrator's refetch is re-created each
    // render, and a tick must call the current one. Because the effect's
    // lifetime is keyed only to `status`, a re-render never restarts (and so
    // never extends) the bounded poll.
    const scheduleNext = (): void => {
      if (cancelled) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        if (cancelled) {
          return;
        }
        ticks += 1;
        if (ticks >= MERGEABILITY_POLL_MAX_TICKS) {
          setHasTimedOut(true);
          return;
        }
        void (async () => {
          try {
            await onRefetchRef.current();
          } catch {
            /* handled by the hook's onError toast / query error state */
          } finally {
            scheduleNext();
          }
        })();
      }, MERGEABILITY_POLL_INTERVAL_MS);
    };

    scheduleNext();

    return () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
  }, [status]);

  const prRef = useMemo(
    () => githubPrRef(owner, repo, overview.number),
    [owner, repo, overview.number]
  );
  const updateBranch = useUpdateBranchMutation(prRef);
  const disableAutoMerge = useDisableAutoMergeMutation(prRef);

  // Terminal state. A merged review says so in the state chip and the
  // merged-by line above, so only a closed one renders here.
  if (status === 'terminal') {
    return overview.state === 'merged' ? null : <ClosedChip />;
  }

  // Unknown mergeability — poll until it resolves or the timer expires.
  if (status === 'unknown') {
    if (hasTimedOut) {
      return (
        <MergeabilityTimedOutRow
          onRefresh={() => {
            ignoreRejection(onRefetch());
          }}
          isRefreshing={isRefetching}
        />
      );
    }
    return <MergeabilityCheckingRow />;
  }

  // Auto-merge active.
  if (overview.autoMerge) {
    return (
      <View className="gap-3">
        <AutoMergeEnabledBanner
          method={overview.autoMerge.method}
          onDisable={() => {
            ignoreRejection(
              disableAutoMerge.mutateAsync({
                prNodeId: overview.prNodeId,
              })
            );
          }}
          isDisabling={disableAutoMerge.isPending}
        />
        {status === 'mergeable' ? (
          <Button
            onPress={() => {
              router.push(
                mergeSheetHref({
                  owner,
                  repo,
                  number: overview.number,
                  mode: 'merge',
                  method: 'merge',
                  expectedHeadSha: overview.headSha,
                })
              );
            }}
            accessibilityLabel={t('prReview.merge.mergeNow')}
          >
            <View className="flex-row items-center gap-2">
              <GitMerge size={14} color={colors.primaryForeground} />
              <Text>{t('prReview.merge.mergeNow')}</Text>
            </View>
          </Button>
        ) : null}
      </View>
    );
  }

  // Blocked.
  if (status === 'blocked') {
    // The panel's rows come from the read the Checks card above it renders, so
    // they are final at the panel's first frame: it never paints a cause the
    // answer replaces, never appends a row after the first paint, and never
    // moves what is below it.
    return (
      <View className="gap-3">
        <BlockedPanel
          reasons={reasons}
          allowUpdateBranch={overview.repo.allowUpdateBranch}
          isUpdatePending={updateBranch.isPending}
          onUpdateBranch={() => {
            ignoreRejection(
              updateBranch.mutateAsync({
                owner,
                repo,
                number: overview.number,
                expectedHeadSha: overview.headSha,
              })
            );
          }}
        />
        {overview.repo.allowAutoMerge ? (
          <Button
            variant="outline"
            onPress={() => {
              const method: AllowedMergeMethod = defaultMergeMethodFor(overview.repo);
              const prMethod: PrMergeMethod = method;
              router.push(
                mergeSheetHref({
                  owner,
                  repo,
                  number: overview.number,
                  mode: 'enable-auto-merge',
                  method: prMethod,
                  expectedHeadSha: overview.headSha,
                })
              );
            }}
            accessibilityLabel={t('prReview.merge.enableAutoMerge')}
          >
            <Text>{t('prReview.merge.enableAutoMerge')}</Text>
          </Button>
        ) : null}
      </View>
    );
  }

  // Mergeable — single "Merge" CTA.
  return (
    <Button
      onPress={() => {
        const m: PrMergeMethod = defaultMergeMethodFor(overview.repo);
        router.push(
          mergeSheetHref({
            owner,
            repo,
            number: overview.number,
            mode: 'merge',
            method: m,
            expectedHeadSha: overview.headSha,
          })
        );
      }}
      accessibilityLabel={t('prReview.merge.mergePullRequest')}
    >
      <View className="flex-row items-center gap-2">
        <GitMerge size={14} color={colors.primaryForeground} />
        <Text>{t('prReview.merge.merge')}</Text>
      </View>
    </Button>
  );
}
