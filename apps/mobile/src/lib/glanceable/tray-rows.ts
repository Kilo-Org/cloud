import { type GlanceableSessionRow } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { isNeedsInputAttentionKind } from '@kilocode/notifications';

import { buildActiveSessionsTrayInput } from '@/lib/active-sessions-live';
import { trpcClient } from '@/lib/trpc';

/** One tray row: the snapshot fields plus the id the recorded ask names. */
export type TraySessionRow = GlanceableSessionRow & { id: string };

export async function defaultFetchTrayRows(
  organizationId: string | null
): Promise<readonly TraySessionRow[]> {
  const data = await trpcClient.activeSessions.list.query(
    buildActiveSessionsTrayInput(organizationId)
  );
  return data.sessions;
}

/** One poll tick's fetch; `null` means the fetch failed. */
export async function fetchTrayRowsOrNull(
  fetchRows: (organizationId: string | null) => Promise<readonly TraySessionRow[]>,
  organizationId: string | null
): Promise<readonly TraySessionRow[] | null> {
  try {
    const rows = await fetchRows(organizationId);
    return rows;
  } catch {
    return null;
  }
}

export async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

export function hasWaitingAnsweredSession(
  rows: readonly TraySessionRow[],
  kiloSessionId: string
): boolean {
  const row = rows.find(candidate => candidate.id === kiloSessionId);
  return row !== undefined && isNeedsInputAttentionKind(row.status);
}
