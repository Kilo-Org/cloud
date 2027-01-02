'use client';

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { formatMs, SLO_OPTIONS } from '@/app/admin/alerting-ttfb/utils';
import {
  AlertingTableRow,
  MinRequestsColumnHead,
  type AlertingTableBaseProps,
} from '@/app/admin/alerting/AlertingTableRow';
import type { TtfbAlertingDraft, TtfbBaseline } from '@/app/admin/alerting-ttfb/types';

type TtfbAlertingTableProps = AlertingTableBaseProps<TtfbAlertingDraft, TtfbBaseline> & {
  onThresholdChange: (modelId: string, value: string) => void;
  onSloChange: (modelId: string, value: string) => void;
};

export function TtfbAlertingTable(props: TtfbAlertingTableProps) {
  return (
    <div className="rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Model</TableHead>
            <TableHead>Enabled</TableHead>
            <TableHead>TTFB Threshold (ms)</TableHead>
            <TableHead>SLO (p-value)</TableHead>
            <TableHead>
              <MinRequestsColumnHead />
            </TableHead>
            <TableHead>Baselines (3d)</TableHead>
            <TableHead>Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {props.configs.length === 0 ? (
            <TableRow>
              <TableCell colSpan={7} className="text-center">
                No TTFB alerting models found
              </TableCell>
            </TableRow>
          ) : (
            props.configs.map(({ model: modelId }) => {
              const draft = props.drafts[modelId];
              const isDisabled = props.savingAll || props.deletingModelId === modelId;

              return (
                <AlertingTableRow
                  key={modelId}
                  modelId={modelId}
                  draft={draft}
                  entry={props.baselines[modelId]}
                  savingAll={props.savingAll}
                  deletingModelId={props.deletingModelId}
                  onToggleEnabled={props.onToggleEnabled}
                  onMinRequestsChange={props.onMinRequestsChange}
                  onLoadBaseline={props.onLoadBaseline}
                  onSuggestDefaults={props.onSuggestDefaults}
                  onDelete={props.onDelete}
                  renderBaseline={baseline => (
                    <div className="text-muted-foreground text-xs">
                      <div>p50: {formatMs(baseline.p50Ttfb3d)}</div>
                      <div>p95: {formatMs(baseline.p95Ttfb3d)}</div>
                      <div>p99: {formatMs(baseline.p99Ttfb3d)}</div>
                      <div className="mt-0.5">{baseline.requests3d.toLocaleString()} reqs</div>
                    </div>
                  )}
                >
                  <TableCell>
                    <Input
                      type="number"
                      step="100"
                      min="100"
                      value={draft?.ttfbThresholdMs ?? ''}
                      onChange={e => props.onThresholdChange(modelId, e.target.value)}
                      className="w-28"
                      disabled={isDisabled}
                    />
                  </TableCell>
                  <TableCell>
                    <Select
                      value={draft?.ttfbSlo ?? '0.95'}
                      onValueChange={value => props.onSloChange(modelId, value)}
                      disabled={isDisabled}
                    >
                      <SelectTrigger size="sm" className="w-20">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {SLO_OPTIONS.map(opt => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </TableCell>
                </AlertingTableRow>
              );
            })
          )}
        </TableBody>
      </Table>
    </div>
  );
}
