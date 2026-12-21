import 'server-only';
import { and, asc, eq, gt, lte, sql } from 'drizzle-orm';

import { maintenance_windows } from '@kilocode/db/schema';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  ENTERPRISE_AUDIENCE_PLAN,
  isMaintenanceWindowVisibleToPlans,
  maintenanceAudienceRequiredPlan,
} from '@kilocode/web-shared/lib/maintenance/audience';
import { userHasEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ROWS = 100;
const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;

type MaintenanceWindowFields = Pick<
  typeof maintenance_windows.$inferSelect,
  'id' | 'title' | 'body' | 'affected_services' | 'audience' | 'starts_at' | 'ends_at'
>;

type CachedWindow = MaintenanceWindowFields & {
  startsAtMs: number;
  endsAtMs: number;
  noticeLeadMs: number;
};

type MaintenanceWindowsSnapshot = {
  fetchedAtMs: number;
  windows: CachedWindow[];
};

let snapshot: MaintenanceWindowsSnapshot | null = null;
let inFlight: Promise<MaintenanceWindowsSnapshot> | null = null;
let generation = 0;
let forcePrimaryFetch = false;

/**
 * Drops the cached snapshot so the next query re-reads maintenance windows.
 * In-flight refreshes started before this call will not store their result.
 * The next refresh reads from the primary database so the mutation is visible
 * instead of caching a lagging read-replica snapshot.
 *
 * The cache is process-local: other server instances keep serving their own
 * snapshot until CACHE_TTL_MS elapses, which bounds cross-instance staleness
 * to the cache TTL.
 */
export function invalidateActiveMaintenanceWindowsCache(): void {
  generation += 1;
  snapshot = null;
  inFlight = null;
  forcePrimaryFetch = true;
}

async function fetchMaintenanceWindowsSnapshot(
  fetchedAtMs: number,
  usePrimary: boolean
): Promise<MaintenanceWindowsSnapshot> {
  const activeFromIso = new Date(fetchedAtMs).toISOString();
  const leadHorizonIso = new Date(fetchedAtMs + CACHE_TTL_MS).toISOString();
  const source = usePrimary ? db : readDb;
  const rows = await source
    .select({
      id: maintenance_windows.id,
      title: maintenance_windows.title,
      body: maintenance_windows.body,
      affected_services: maintenance_windows.affected_services,
      audience: maintenance_windows.audience,
      starts_at: maintenance_windows.starts_at,
      ends_at: maintenance_windows.ends_at,
      notice_lead_hours: maintenance_windows.notice_lead_hours,
    })
    .from(maintenance_windows)
    .where(
      and(
        eq(maintenance_windows.status, 'scheduled'),
        gt(maintenance_windows.ends_at, activeFromIso),
        lte(
          maintenance_windows.starts_at,
          sql`${leadHorizonIso}::timestamptz + (${maintenance_windows.notice_lead_hours} * interval '1 hour')`
        )
      )
    )
    .orderBy(asc(maintenance_windows.starts_at))
    .limit(CACHE_MAX_ROWS);

  return {
    fetchedAtMs,
    windows: rows.map(row => ({
      id: row.id,
      title: row.title,
      body: row.body,
      affected_services: row.affected_services,
      audience: row.audience,
      starts_at: row.starts_at,
      ends_at: row.ends_at,
      startsAtMs: new Date(row.starts_at).getTime(),
      endsAtMs: new Date(row.ends_at).getTime(),
      noticeLeadMs: row.notice_lead_hours * MILLISECONDS_PER_HOUR,
    })),
  };
}

async function getMaintenanceWindowsSnapshot(): Promise<MaintenanceWindowsSnapshot> {
  const nowMs = Date.now();
  if (snapshot && nowMs >= snapshot.fetchedAtMs && nowMs - snapshot.fetchedAtMs < CACHE_TTL_MS) {
    return snapshot;
  }
  if (inFlight) {
    return inFlight;
  }

  const generationAtStart = generation;
  const fetchedAtMs = nowMs;
  const readFromPrimary = forcePrimaryFetch;
  const request = fetchMaintenanceWindowsSnapshot(fetchedAtMs, readFromPrimary).then(
    nextSnapshot => {
      if (generation === generationAtStart) {
        snapshot = nextSnapshot;
        if (readFromPrimary) {
          forcePrimaryFetch = false;
        }
      }
      return nextSnapshot;
    }
  );
  inFlight = request;
  try {
    return await request;
  } finally {
    if (inFlight === request) {
      inFlight = null;
    }
  }
}

function toOutputWindow(window: CachedWindow): MaintenanceWindowFields {
  return {
    id: window.id,
    title: window.title,
    body: window.body,
    affected_services: window.affected_services,
    audience: window.audience,
    starts_at: window.starts_at,
    ends_at: window.ends_at,
  };
}

/**
 * Maintenance windows whose lead time has opened and that have not ended.
 * Cancelled and completed windows never appear, and enterprise windows are
 * hidden from users outside an enterprise-plan organization.
 */
export const maintenanceRouter = createTRPCRouter({
  active: baseProcedure.query(async ({ ctx }) => {
    const nowMs = Date.now();
    const cached = await getMaintenanceWindowsSnapshot();
    const active = cached.windows.filter(
      window => window.startsAtMs <= nowMs + window.noticeLeadMs && window.endsAtMs > nowMs
    );

    if (active.length === 0) {
      return [];
    }

    if (!active.some(window => maintenanceAudienceRequiredPlan(window.audience) !== null)) {
      return active.map(toOutputWindow);
    }

    const isEnterprise = await userHasEnterpriseOrganization(ctx.user.id, readDb);
    const visiblePlans = isEnterprise ? [ENTERPRISE_AUDIENCE_PLAN] : [];
    return active
      .filter(window => isMaintenanceWindowVisibleToPlans(window.audience, visiblePlans))
      .map(toOutputWindow);
  }),
});
