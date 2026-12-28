import 'server-only';

import { and, eq, inArray, ne, or, sql } from 'drizzle-orm';
import {
  cloud_agent_pr_watch_activity,
  cloud_agent_pr_watches,
  platform_integrations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  assertGitHubInstallationRuntimeAuthorized,
  GitHubRuntimeAuthorizationError,
} from '@/lib/integrations/github/runtime-authorization';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import { getStandardGitHubAppBotUserIdForEnv } from '@/lib/integrations/platforms/github/app-identity';
import {
  normalizeWatchPrEvent,
  projectWatchPrEvent,
  watchPrEventMatches,
  watchPrProjectionSchema,
  type WatchPrEvent,
} from './watch-pr-events';
import { replayWatchPrCiEvents, retainWatchPrCiEvent } from './watch-pr-ci-inbox';

function eventTargetsWatch(
  watch: Pick<
    typeof cloud_agent_pr_watches.$inferSelect,
    'pr_number' | 'head_ref' | 'base_ref' | 'head_sha'
  >,
  event: WatchPrEvent
) {
  if (event.kind === 'pull_request' || event.kind === 'feedback')
    return watch.pr_number === event.prNumber;
  if (event.kind === 'push') return watch.head_ref === event.ref || watch.base_ref === event.ref;
  if (event.kind === 'check' && event.prNumbers.length > 0)
    return watch.head_sha === event.sha || event.prNumbers.includes(watch.pr_number);
  return watch.head_sha === event.sha;
}

export async function observeWatchPrWebhook(input: {
  eventType: string;
  payload: unknown;
  deliveryId: string;
  appType: GitHubAppType;
}): Promise<void> {
  const event = normalizeWatchPrEvent(input.eventType, input.payload);
  if (!event) return;
  const isCiEvent = event.kind === 'check' || event.kind === 'status';
  const target =
    event.kind === 'pull_request' || event.kind === 'feedback'
      ? eq(cloud_agent_pr_watches.pr_number, event.prNumber)
      : event.kind === 'push'
        ? or(
            eq(cloud_agent_pr_watches.head_ref, event.ref),
            eq(cloud_agent_pr_watches.base_ref, event.ref)
          )
        : event.kind === 'check' && event.prNumbers.length > 0
          ? or(
              eq(cloud_agent_pr_watches.head_sha, event.sha),
              inArray(cloud_agent_pr_watches.pr_number, event.prNumbers)
            )
          : eq(cloud_agent_pr_watches.head_sha, event.sha);
  const candidates = await db
    .select({
      watch: {
        id: cloud_agent_pr_watches.id,
        kilo_user_id: cloud_agent_pr_watches.kilo_user_id,
        organization_id: cloud_agent_pr_watches.organization_id,
        integration_id: cloud_agent_pr_watches.integration_id,
        pr_number: cloud_agent_pr_watches.pr_number,
        head_ref: cloud_agent_pr_watches.head_ref,
        base_ref: cloud_agent_pr_watches.base_ref,
        head_sha: cloud_agent_pr_watches.head_sha,
        expires_at: cloud_agent_pr_watches.expires_at,
      },
      userId: platform_integrations.owned_by_user_id,
      organizationId: platform_integrations.owned_by_organization_id,
      repositoryAccess: platform_integrations.repository_access,
      repositories: platform_integrations.repositories,
    })
    .from(cloud_agent_pr_watches)
    .innerJoin(
      platform_integrations,
      eq(platform_integrations.id, cloud_agent_pr_watches.integration_id)
    )
    .where(
      and(
        eq(cloud_agent_pr_watches.installation_id, event.installationId),
        eq(cloud_agent_pr_watches.github_app_type, input.appType),
        eq(cloud_agent_pr_watches.repository_id, event.repositoryId),
        ne(cloud_agent_pr_watches.status, 'finished'),
        isCiEvent ? or(target, sql`${cloud_agent_pr_watches.expires_at} > now()`) : target
      )
    );

  const eligible = candidates.filter(candidate => {
    const { watch } = candidate;
    const ownerMatches = watch.organization_id
      ? candidate.organizationId === watch.organization_id && candidate.userId === null
      : candidate.userId === watch.kilo_user_id && candidate.organizationId === null;
    const repositoryAllowed =
      candidate.repositoryAccess === 'all' ||
      (candidate.repositoryAccess === 'selected' &&
        candidate.repositories?.some(repo => String(repo.id) === event.repositoryId));
    return ownerMatches && repositoryAllowed;
  });

  // CI receipts are only replayable for repositories with an active watch:
  // replay ignores receipts older than the watch's creation timestamp. Expired
  // watches are only finished lazily when targeted, so don't keep retaining
  // receipts for a repository whose watches have all expired.
  const now = Date.now();
  const hasUnexpiredWatch = eligible.some(
    candidate => new Date(candidate.watch.expires_at).getTime() > now
  );
  if (isCiEvent && hasUnexpiredWatch) {
    await retainWatchPrCiEvent({ event, deliveryId: input.deliveryId, appType: input.appType });
  }

  const authorizedIntegrations = new Map<string, boolean>();
  for (const candidate of eligible) {
    const { watch } = candidate;
    if (!eventTargetsWatch(watch, event)) continue;
    let authorized = authorizedIntegrations.get(watch.integration_id);
    if (authorized === undefined) {
      try {
        await assertGitHubInstallationRuntimeAuthorized(
          event.installationId,
          input.appType,
          watch.integration_id,
          'agent'
        );
        authorized = true;
      } catch (error) {
        if (!(error instanceof GitHubRuntimeAuthorizationError)) throw error;
        authorized = false;
      }
      authorizedIntegrations.set(watch.integration_id, authorized);
    }
    if (!authorized) continue;
    await db.transaction(async tx => {
      const [current] = await tx
        .select()
        .from(cloud_agent_pr_watches)
        .where(
          and(
            eq(cloud_agent_pr_watches.id, watch.id),
            ne(cloud_agent_pr_watches.status, 'finished')
          )
        )
        .for('update');
      if (!current || !watchPrEventMatches(current, event)) return;
      const [receipt] = await tx
        .select({ id: cloud_agent_pr_watch_activity.id })
        .from(cloud_agent_pr_watch_activity)
        .where(
          and(
            eq(cloud_agent_pr_watch_activity.watch_id, current.id),
            eq(cloud_agent_pr_watch_activity.delivery_id, input.deliveryId)
          )
        )
        .limit(1);
      if (receipt) return;
      const now = new Date().toISOString();
      const selfActorIds =
        input.appType === 'standard' ? [getStandardGitHubAppBotUserIdForEnv()] : [];
      let next =
        new Date(current.expires_at).getTime() <= Date.now()
          ? {
              ...current,
              status: 'finished' as const,
              generation: current.generation + 1,
              lifecycle_reason: 'expired',
              projection: {
                ...watchPrProjectionSchema.parse(current.projection),
                pending: [],
                needsAttention: false,
              },
            }
          : projectWatchPrEvent(current, event, current.generation, selfActorIds);
      if (next.status !== 'finished' && next.head_sha !== current.head_sha) {
        next = await replayWatchPrCiEvents(tx, current, next, input.appType);
      }
      await tx.insert(cloud_agent_pr_watch_activity).values({
        watch_id: current.id,
        generation: next.generation,
        delivery_id: input.deliveryId,
        kind: 'observation',
        reason:
          next.status === 'finished'
            ? next.lifecycle_reason
            : next === current
              ? 'unchanged'
              : 'projected',
        data: event,
      });
      await tx
        .update(cloud_agent_pr_watches)
        .set({
          head_ref: next.head_ref,
          base_ref: next.base_ref,
          head_sha: next.head_sha,
          base_sha: next.base_sha,
          status: next.status,
          generation: next.generation,
          lifecycle_reason: next.lifecycle_reason,
          pending_revision: next.pending_revision,
          projection: next.projection,
          last_event_at: now,
          updated_at: now,
        })
        .where(
          and(
            eq(cloud_agent_pr_watches.id, current.id),
            eq(cloud_agent_pr_watches.generation, current.generation)
          )
        );
    });
  }
}
