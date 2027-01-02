'use client';

import type { ReactNode } from 'react';
import { TableCell, TableRow } from '@/components/ui/table';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { BaselineCell } from '@/app/admin/alerting/BaselineCell';
import type { BaselineEntry } from '@/app/admin/alerting/types';
import { Info } from 'lucide-react';

type ModelHandler = (modelId: string) => void;
type ModelValueHandler = (modelId: string, value: string) => void;

type RowControls = {
  savingAll: boolean;
  deletingModelId: string | null;
  onToggleEnabled: (modelId: string, enabled: boolean) => void;
  onMinRequestsChange: ModelValueHandler;
  onLoadBaseline: ModelHandler;
  onSuggestDefaults: ModelHandler;
  onDelete: ModelHandler;
};

export type AlertingTableBaseProps<TDraft, TBaseline> = RowControls & {
  configs: Array<{ model: string }>;
  drafts: Record<string, TDraft>;
  baselines: Record<string, BaselineEntry<TBaseline>>;
};

type AlertingTableRowProps<
  TDraft extends { enabled: boolean; minRequestsPerWindow: string },
  TBaseline,
> = RowControls & {
  modelId: string;
  draft: TDraft | undefined;
  entry: BaselineEntry<TBaseline> | undefined;
  switchAriaLabel?: string;
  minRequestsAriaLabel?: string;
  renderBaseline: (baseline: TBaseline) => ReactNode;
  children?: ReactNode;
};

export function MinRequestsColumnHead() {
  return (
    <div className="flex items-center gap-1">
      <span>Min Requests</span>
      <span title="Minimum requests required in each short window">
        <Info className="text-muted-foreground h-4 w-4" />
      </span>
    </div>
  );
}

export function AlertingTableRow<
  TDraft extends { enabled: boolean; minRequestsPerWindow: string },
  TBaseline,
>({
  modelId,
  draft,
  entry,
  savingAll,
  deletingModelId,
  onToggleEnabled,
  onMinRequestsChange,
  onLoadBaseline,
  onSuggestDefaults,
  onDelete,
  switchAriaLabel,
  minRequestsAriaLabel,
  renderBaseline,
  children,
}: AlertingTableRowProps<TDraft, TBaseline>) {
  const status = entry?.status;
  const isDeleting = deletingModelId === modelId;
  const isDisabled = savingAll || isDeleting;

  return (
    <TableRow className={isDisabled ? 'opacity-60' : ''}>
      <TableCell className="font-mono text-sm">{modelId}</TableCell>
      <TableCell>
        <Switch
          aria-label={switchAriaLabel}
          checked={draft?.enabled ?? false}
          onCheckedChange={checked => onToggleEnabled(modelId, checked)}
          disabled={isDisabled}
        />
      </TableCell>
      {children}
      <TableCell>
        <Input
          aria-label={minRequestsAriaLabel}
          type="number"
          step="1"
          min="1"
          value={draft?.minRequestsPerWindow ?? ''}
          onChange={e => onMinRequestsChange(modelId, e.target.value)}
          className="w-24"
          disabled={isDisabled}
        />
      </TableCell>
      <TableCell>
        <BaselineCell entry={entry} renderBaseline={renderBaseline} />
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onLoadBaseline(modelId)}
            disabled={status === 'loading' || isDisabled}
          >
            {status === 'loading' ? 'Loading...' : 'Load baseline'}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onSuggestDefaults(modelId)}
            disabled={status === 'loading' || isDisabled}
          >
            Suggest
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onDelete(modelId)}
            disabled={isDisabled}
            className="text-destructive hover:text-destructive"
          >
            {isDeleting ? 'Deleting...' : 'Delete'}
          </Button>
        </div>
      </TableCell>
    </TableRow>
  );
}
