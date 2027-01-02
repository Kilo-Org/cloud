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
import { formatPercent } from '@/app/admin/alerting/utils';
import {
  AlertingTableRow,
  MinRequestsColumnHead,
  type AlertingTableBaseProps,
} from '@/app/admin/alerting/AlertingTableRow';
import type { AlertingDraft, AlertingBaseline } from '@/app/admin/alerting/types';

type AlertingTableProps = AlertingTableBaseProps<AlertingDraft, AlertingBaseline> & {
  onErrorRateChange: (modelId: string, value: string) => void;
};

export function AlertingTable(props: AlertingTableProps) {
  return (
    <div className="rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Model</TableHead>
            <TableHead>Enabled</TableHead>
            <TableHead>Error Rate (%)</TableHead>
            <TableHead>
              <MinRequestsColumnHead />
            </TableHead>
            <TableHead>Baselines</TableHead>
            <TableHead>Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {props.configs.length === 0 ? (
            <TableRow>
              <TableCell colSpan={6} className="text-center">
                No alerting models found
              </TableCell>
            </TableRow>
          ) : (
            props.configs.map(({ model: modelId }) => {
              const draft = props.drafts[modelId];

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
                  switchAriaLabel={`Enable alerting for ${modelId}`}
                  minRequestsAriaLabel={`Min requests for ${modelId}`}
                  renderBaseline={baseline => (
                    <div className="text-muted-foreground text-xs">
                      <div>
                        1d: {formatPercent(baseline.errorRate1d)} (
                        {baseline.requests1d.toLocaleString()})
                      </div>
                      <div>
                        3d: {formatPercent(baseline.errorRate3d)} (
                        {baseline.requests3d.toLocaleString()})
                      </div>
                      <div>
                        7d: {formatPercent(baseline.errorRate7d)} (
                        {baseline.requests7d.toLocaleString()})
                      </div>
                    </div>
                  )}
                >
                  <TableCell>
                    <Input
                      aria-label={`Error rate (%) for ${modelId}`}
                      type="number"
                      step="0.01"
                      min="0.01"
                      max="99.99"
                      value={draft?.errorRatePercent ?? ''}
                      onChange={e => props.onErrorRateChange(modelId, e.target.value)}
                      className="w-28"
                      disabled={props.savingAll || props.deletingModelId === modelId}
                    />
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
