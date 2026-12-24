import { StatusSpinner } from './StatusSpinner';
import { TriangleAlert } from 'lucide-react';
import {
  LATEST_RUN_FAILURE_KINDS,
  isLatestRunFailureStatus,
} from '@kilocode/session-ingest-contracts';
import {
  isWorkspaceAttentionStatus,
  isWorkspaceRunningStatus,
  WORKSPACE_ACTIVE_STATUSES,
} from '@/lib/cloud-agent/workspace-activity';

const VISIBLE_STATUSES: ReadonlySet<string> = new Set([
  ...WORKSPACE_ACTIVE_STATUSES,
  ...LATEST_RUN_FAILURE_KINDS,
]);

export type SessionActivityIndicatorKind = 'working' | 'attention' | 'failure';

export function shouldShowSessionStatus(status: string | null, _statusUpdatedAt: string | null) {
  if (!status || !VISIBLE_STATUSES.has(status)) return false;
  return true;
}

export function getSessionActivityIndicatorKind(
  status: string | null,
  statusUpdatedAt: string | null
): SessionActivityIndicatorKind | null {
  if (!shouldShowSessionStatus(status, statusUpdatedAt)) return null;

  if (isWorkspaceRunningStatus(status)) return 'working';
  if (isWorkspaceAttentionStatus(status)) return 'attention';
  if (isLatestRunFailureStatus(status)) return 'failure';

  return null;
}

export function SessionStatusIndicator({
  status,
  statusUpdatedAt,
}: {
  status: string | null;
  statusUpdatedAt: string | null;
}) {
  const indicatorKind = getSessionActivityIndicatorKind(status, statusUpdatedAt);
  if (!indicatorKind || !status) return null;

  switch (indicatorKind) {
    case 'working':
      return (
        <StatusSpinner
          className="text-muted-foreground h-4 w-4 shrink-0"
          title={status === 'retry' ? 'Retrying' : 'Busy'}
        />
      );
    case 'attention':
      return <NeedsAttentionIndicator title={getNeedsAttentionTitle(status)} />;
    case 'failure': {
      const title =
        status === 'system_interrupted' ? 'Last run stopped unexpectedly' : 'Last run failed';
      return (
        <span title={title} aria-label={title} role="img" className="flex shrink-0">
          <TriangleAlert className="text-destructive h-4 w-4" aria-hidden="true" />
        </span>
      );
    }
  }
}

function NeedsAttentionIndicator({ title }: { title: string }) {
  return (
    <span className="relative flex h-2 w-2 shrink-0" title={title} aria-label={title}>
      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-400 opacity-75" />
      <span className="relative inline-flex h-2 w-2 rounded-full bg-red-500" />
    </span>
  );
}

function getNeedsAttentionTitle(status: string) {
  switch (status) {
    case 'question':
      return 'Waiting for answer';
    case 'permission':
      return 'Waiting for permission';
    default:
      return 'Needs attention';
  }
}
