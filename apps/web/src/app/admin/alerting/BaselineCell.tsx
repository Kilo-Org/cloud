'use client';

import type { ReactNode } from 'react';
import type { BaselineEntry } from '@/app/admin/alerting/types';

type BaselineCellProps<T> = {
  entry: BaselineEntry<T> | undefined;
  renderBaseline: (baseline: T) => ReactNode;
};

export function BaselineCell<T>({ entry, renderBaseline }: BaselineCellProps<T>) {
  if (!entry) {
    return <div className="text-muted-foreground text-xs">Not loaded</div>;
  }
  switch (entry.status) {
    case 'loading':
      return <div className="text-muted-foreground text-sm">Loading…</div>;
    case 'error':
      return <div className="text-destructive text-xs">Failed to load</div>;
    case 'ready':
      return entry.baseline === null ? (
        <div className="text-muted-foreground text-xs">No data</div>
      ) : (
        <>{renderBaseline(entry.baseline)}</>
      );
  }
}
