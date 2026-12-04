'use client';

import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import {
  CLASSIFIER_SUBTASK_TYPES,
  CLASSIFIER_TASK_TYPES,
  ClassifierSubtaskTypeSchema,
  ClassifierTaskTypeSchema,
  type ClassifierSubtaskType,
  type ClassifierTaskType,
} from '@kilocode/auto-routing-contracts';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { useDebouncedValue } from '@/components/organizations/guardrails/mcp-and-skills/use-debounced-value';
import { OrganizationPageHeader } from '@/components/organizations/OrganizationPageHeader';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  REQUEST_LOGS_LIMIT,
  REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH,
  REQUEST_LOGS_PROJECT_ID_MAX_LENGTH,
  REQUEST_LOGS_START_TIME_MAX_AGE_DAYS,
  RequestLogAutoModelSchema,
  isRequestLogStartTimeInBounds,
  type RequestLogAutoModel,
} from '@/lib/request-logs/filters';
import { useTRPC } from '@/lib/trpc/utils';
import { cn } from '@/lib/utils';
import { ABSENT_CELL } from './detail-primitives';
import { formatCount, formatMicrodollarsAsUsd, formatRequestTime } from './format';
import { EnkryptUsageTab, parseEnkryptFilters } from './EnkryptUsageTab';
import { RequestLogDetailsSheet, userLabel, type RequestLogRow } from './RequestLogDetailsSheet';
import { OptionFilter, StartTimeFilter, UserFilter, parseStartParam } from './RequestLogFilters';

const COLUMNS = [
  { label: 'Time' },
  { label: 'User' },
  { label: 'Project ID' },
  { label: 'Model' },
  { label: 'Provider' },
  { label: 'Cost', numeric: true },
  { label: 'Input tokens', numeric: true },
  { label: 'Output tokens', numeric: true },
  { label: 'BYOK' },
] as const;

const FILTER_DEBOUNCE_MS = 300;

const AUTO_MODEL_OPTIONS = [
  { value: 'kilo-auto/efficient', label: 'Auto Efficient' },
  { value: 'kilo-auto/frontier', label: 'Auto Frontier' },
] as const satisfies readonly { value: RequestLogAutoModel; label: string }[];

function taxonomyOption<T extends string>(value: T) {
  return { value, label: value.charAt(0).toUpperCase() + value.slice(1).replaceAll('_', ' ') };
}

const TASK_TYPE_OPTIONS = CLASSIFIER_TASK_TYPES.map(taxonomyOption);
const SUBTASK_OPTIONS = CLASSIFIER_SUBTASK_TYPES.map(taxonomyOption);

function RequestLogTableRow({
  row,
  selected,
  onSelect,
}: {
  row: RequestLogRow;
  selected: boolean;
  onSelect: (row: RequestLogRow) => void;
}) {
  const handleKeyDown = (event: KeyboardEvent<HTMLTableRowElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(row);
    }
  };

  return (
    <TableRow
      tabIndex={0}
      aria-selected={selected}
      data-state={selected ? 'selected' : undefined}
      onClick={() => onSelect(row)}
      onKeyDown={handleKeyDown}
      className="focus-visible:ring-ring cursor-pointer focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
    >
      <TableCell className="whitespace-nowrap tabular-nums" title={row.created_at}>
        {formatRequestTime(row.created_at)}
      </TableCell>
      <TableCell className="max-w-48">
        <div className="truncate" title={row.user.email ?? row.user.id}>
          {userLabel(row.user)}
        </div>
      </TableCell>
      <TableCell className="max-w-48">
        <div
          className="ph-no-capture truncate font-mono text-xs"
          title={row.project_id ?? undefined}
        >
          {row.project_id ?? ABSENT_CELL}
        </div>
      </TableCell>
      <TableCell className="max-w-64">
        <div className="truncate font-mono text-xs" title={row.model ?? undefined}>
          {row.model ?? ABSENT_CELL}
        </div>
      </TableCell>
      <TableCell className="whitespace-nowrap">{row.provider ?? ABSENT_CELL}</TableCell>
      <TableCell className="text-right whitespace-nowrap tabular-nums">
        {formatMicrodollarsAsUsd(row.cost_microdollars)}
      </TableCell>
      <TableCell className="text-right tabular-nums">{formatCount(row.input_tokens)}</TableCell>
      <TableCell className="text-right tabular-nums">{formatCount(row.output_tokens)}</TableCell>
      <TableCell>
        {row.is_user_byok ? <Badge variant="secondary">BYOK</Badge> : ABSENT_CELL}
      </TableCell>
    </TableRow>
  );
}

function LoadingRows() {
  return Array.from({ length: 8 }, (_, rowIndex) => (
    <TableRow key={rowIndex}>
      {COLUMNS.map(column => (
        <TableCell key={column.label}>
          <Skeleton className="h-4 w-16" />
        </TableCell>
      ))}
    </TableRow>
  ));
}

type RequestFilters = {
  startTime: string | null;
  userId: string | null;
  modelPrefix: string;
  autoModel: RequestLogAutoModel | null;
  taskType: ClassifierTaskType | null;
  subtask: ClassifierSubtaskType | null;
};

type FilterParamUpdate = Partial<
  Record<'start' | 'user' | 'model' | 'auto' | 'task' | 'subtask', string | null>
>;

function ModelPrefixFilter({
  modelPrefix,
  onChange,
}: {
  modelPrefix: string;
  onChange: (modelPrefix: string) => void;
}) {
  const [value, setValue] = useState(modelPrefix);
  const debouncedValue = useDebouncedValue(value.trim(), FILTER_DEBOUNCE_MS);

  useEffect(() => {
    if (debouncedValue !== modelPrefix) onChange(debouncedValue);
  }, [debouncedValue, modelPrefix, onChange]);

  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="request-logs-model">Model prefix</Label>
      <Input
        id="request-logs-model"
        value={value}
        maxLength={REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH}
        placeholder="e.g. anthropic/"
        autoComplete="off"
        spellCheck={false}
        className="w-56 font-mono text-xs"
        onChange={event => setValue(event.target.value)}
      />
    </div>
  );
}

function RequestsTab({
  organizationId,
  filters,
  projectId,
  onProjectIdChange,
  onFiltersChange,
}: {
  organizationId: string;
  filters: RequestFilters;
  projectId: string;
  onProjectIdChange: (value: string) => void;
  onFiltersChange: (update: FilterParamUpdate) => void;
}) {
  const trpc = useTRPC();
  const [selectedRow, setSelectedRow] = useState<RequestLogRow | null>(null);
  const [mountedAt] = useState(() => Date.now());
  const debouncedProjectId = useDebouncedValue(projectId, FILTER_DEBOUNCE_MS);
  const startTimeError =
    filters.startTime && !isRequestLogStartTimeInBounds(Date.parse(filters.startTime), mountedAt)
      ? `Choose a start time within the past ${REQUEST_LOGS_START_TIME_MAX_AGE_DAYS} days.`
      : null;
  const logsQuery = useQuery({
    ...trpc.organizations.requestLogs.list.queryOptions({
      organizationId,
      startTime: filters.startTime ?? undefined,
      userId: filters.userId ?? undefined,
      modelPrefix: filters.modelPrefix || undefined,
      projectId: debouncedProjectId || undefined,
      autoModel: filters.autoModel ?? undefined,
      taskType: filters.taskType ?? undefined,
      subtask: filters.subtask ?? undefined,
    }),
    enabled: startTimeError === null,
  });
  const rows = logsQuery.data ?? [];
  const isFiltered = Boolean(
    filters.userId ||
    filters.modelPrefix ||
    debouncedProjectId ||
    filters.autoModel ||
    filters.taskType ||
    filters.subtask
  );
  const onModelPrefixChange = useCallback(
    (modelPrefix: string) => onFiltersChange({ model: modelPrefix || null }),
    [onFiltersChange]
  );

  return (
    <div className="flex flex-col gap-y-6">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start gap-3">
          <StartTimeFilter
            id="request-logs-start"
            startTime={filters.startTime}
            rollingTime={logsQuery.dataUpdatedAt || mountedAt}
            error={startTimeError}
            onChange={startTime => onFiltersChange({ start: startTime })}
          />
          <UserFilter
            id="request-logs-user"
            organizationId={organizationId}
            userId={filters.userId}
            onChange={userId => onFiltersChange({ user: userId })}
          />
          <ModelPrefixFilter modelPrefix={filters.modelPrefix} onChange={onModelPrefixChange} />
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="request-logs-project">Project ID</Label>
            <Input
              id="request-logs-project"
              value={projectId}
              maxLength={REQUEST_LOGS_PROJECT_ID_MAX_LENGTH}
              autoComplete="off"
              spellCheck={false}
              className="w-56 font-mono text-xs"
              onInput={event => onProjectIdChange(event.currentTarget.value)}
            />
          </div>
          <OptionFilter
            id="request-logs-auto"
            label="Auto model"
            allLabel="All models"
            value={filters.autoModel}
            options={AUTO_MODEL_OPTIONS}
            onChange={auto => onFiltersChange({ auto })}
          />
          <OptionFilter
            id="request-logs-task"
            label="Task type"
            allLabel="All task types"
            value={filters.taskType}
            options={TASK_TYPE_OPTIONS}
            onChange={task => onFiltersChange({ task })}
          />
          <OptionFilter
            id="request-logs-subtask"
            label="Subtask"
            allLabel="All subtasks"
            value={filters.subtask}
            options={SUBTASK_OPTIONS}
            onChange={subtask => onFiltersChange({ subtask })}
          />
          <Button
            variant="outline"
            size="sm"
            className="mt-6 ml-auto"
            onClick={() => void logsQuery.refetch()}
            disabled={logsQuery.isFetching || startTimeError !== null}
          >
            <RefreshCw className={cn('size-4', logsQuery.isFetching && 'animate-spin')} />
            Refresh
          </Button>
        </div>
        <p className="text-muted-foreground text-sm">
          Up to {REQUEST_LOGS_LIMIT} of the organization&apos;s gateway requests from the hour
          before the start time, newest first. Select a request to see how it was routed.
        </p>
      </div>

      {logsQuery.error ? (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" />
          <AlertDescription>
            Could not load request logs: {logsQuery.error.message}
          </AlertDescription>
        </Alert>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                {COLUMNS.map(column => (
                  <TableHead
                    key={column.label}
                    className={cn('whitespace-nowrap', 'numeric' in column && 'text-right')}
                  >
                    {column.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {startTimeError ? (
                <TableRow>
                  <TableCell
                    colSpan={COLUMNS.length}
                    className="text-muted-foreground py-10 text-center"
                  >
                    Choose a valid start time to see requests.
                  </TableCell>
                </TableRow>
              ) : logsQuery.isPending ? (
                <LoadingRows />
              ) : rows.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={COLUMNS.length}
                    className="text-muted-foreground py-10 text-center"
                  >
                    {isFiltered
                      ? 'No requests match these filters in the hour before the start time.'
                      : 'No requests in the hour before the start time.'}
                  </TableCell>
                </TableRow>
              ) : (
                rows.map(row => (
                  <RequestLogTableRow
                    key={row.id}
                    row={row}
                    selected={selectedRow?.id === row.id}
                    onSelect={setSelectedRow}
                  />
                ))
              )}
            </TableBody>
          </Table>
        </div>
      )}

      <RequestLogDetailsSheet
        organizationId={organizationId}
        row={selectedRow}
        onOpenChange={open => {
          if (!open) setSelectedRow(null);
        }}
      />
    </div>
  );
}

export function RequestLogsPage({
  organizationId,
  enkryptEnabled,
}: {
  organizationId: string;
  enkryptEnabled: boolean;
}) {
  const searchParams = useSearchParams();
  // Project IDs can contain private repository names. Keep them out of page URLs and analytics.
  const [projectFilter, setProjectFilter] = useState({ organizationId, value: '' });
  const projectId = projectFilter.organizationId === organizationId ? projectFilter.value : '';
  const tabParam = searchParams.get('tab');
  const activeTab = tabParam === 'enkrypt' && enkryptEnabled ? 'enkrypt' : 'requests';
  const filters: RequestFilters = {
    startTime: parseStartParam(searchParams.get('start')),
    userId: searchParams.get('user') || null,
    modelPrefix: searchParams.get('model')?.trim() ?? '',
    autoModel: RequestLogAutoModelSchema.safeParse(searchParams.get('auto')).data ?? null,
    taskType: ClassifierTaskTypeSchema.safeParse(searchParams.get('task')).data ?? null,
    subtask: ClassifierSubtaskTypeSchema.safeParse(searchParams.get('subtask')).data ?? null,
  };

  const replaceParams = useCallback((update: Record<string, string | null>) => {
    // Read the current URL so closely spaced filter changes preserve one another.
    const url = new URL(window.location.href);
    for (const [name, value] of Object.entries(update)) {
      if (value === null) url.searchParams.delete(name);
      else url.searchParams.set(name, value);
    }
    window.history.replaceState(null, '', url);
  }, []);

  return (
    <div className="flex w-full flex-col gap-y-6 p-4 md:p-6">
      <OrganizationPageHeader organizationId={organizationId} title="Request Logs" />
      <Tabs
        value={activeTab}
        onValueChange={value => replaceParams({ tab: value === 'requests' ? null : value })}
        className="flex flex-col gap-4"
      >
        <TabsList className="self-start">
          <TabsTrigger value="requests">Requests</TabsTrigger>
          {enkryptEnabled && <TabsTrigger value="enkrypt">Enkrypt</TabsTrigger>}
        </TabsList>
        <TabsContent value="requests">
          <RequestsTab
            key={organizationId}
            organizationId={organizationId}
            filters={filters}
            projectId={projectId}
            onProjectIdChange={value => setProjectFilter({ organizationId, value })}
            onFiltersChange={replaceParams}
          />
        </TabsContent>
        {enkryptEnabled && (
          <TabsContent value="enkrypt">
            <EnkryptUsageTab
              organizationId={organizationId}
              filters={parseEnkryptFilters(searchParams)}
              onFiltersChange={replaceParams}
            />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
