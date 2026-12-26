'use client';

import { adminFetch } from '@/lib/admin/admin-fetch';

import { Button } from '@/components/ui/button';
import { formatUtcDateTime } from '@/components/usage-analytics/format';
import { useQuery } from '@tanstack/react-query';
import type { UserDetailProps } from '@/types/admin';
import { useState, useMemo } from 'react';
import type {
  ApiResponse,
  OtherDimension,
  GroupedData,
  SessionSummary,
  TimeDimension,
  TimeWindow,
  UsageForTableDisplay,
} from '../../api/users/heuristic-analysis/types';
import {
  DEFAULT_TIME_WINDOW,
  OTHER_DIMENSIONS,
  TIME_DIMENSIONS,
  TIME_WINDOW_OPTIONS,
} from '../../api/users/heuristic-analysis/types';
import { CopyJsonButton } from '@/components/admin/CopyJsonButton';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { getUserAgentName } from '@/lib/user-agent';

type TableColumn<T> = {
  /** Unique per column; several columns may render the same field. */
  id: string;
  key: keyof T;
  title: string;
  render: (row: T) => string | React.ReactElement;
  visible: boolean;
};

const bucketLabels = { day: 'Day', week: 'Week starting', month: 'Month' };
const utcDay = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', dateStyle: 'medium' });
const utcMonth = new Intl.DateTimeFormat(undefined, {
  timeZone: 'UTC',
  month: 'short',
  year: 'numeric',
});

function formatBucket(value: string | null | undefined, grouping: Exclude<TimeDimension, 'total'>) {
  if (!value) return 'N/A';
  // Week and month keys include a PostgreSQL midnight suffix. All keys start with the UTC date.
  const date = new Date(value.slice(0, 10));
  return (grouping === 'month' ? utcMonth : utcDay).format(date);
}

const formatMicrodollars = (microdollars: number | null | undefined) =>
  `$${((microdollars ?? 0) / 1_000_000).toFixed(6)}`;

const formatTokens = (tokens: number | null | undefined) => (tokens ?? 0).toLocaleString();

/** Columns whose full text shows on hover, since cells truncate. */
const HOVER_FULL_TEXT = new Set(['http_user_agent', 'user_agent_raw', 'session_id']);

const createMicrodollarUsageColumns = (
  onSelectSession: (sessionId: string) => void
): TableColumn<UsageForTableDisplay>[] => [
  {
    id: 'created_at',
    key: 'created_at',
    title: 'Created at (UTC)',
    render: row => (row.created_at ? formatUtcDateTime(row.created_at, 'millisecond') : 'N/A'),
    visible: true,
  },
  {
    id: 'session_id',
    key: 'session_id',
    title: 'Session',
    render: row => {
      const sessionId = row.session_id;
      if (!sessionId) return 'N/A';
      return (
        <button
          type="button"
          className="underline decoration-dotted"
          title="Show only this session's requests, in order"
          onClick={() => onSelectSession(sessionId)}
        >
          {sessionId}
        </button>
      );
    },
    visible: true,
  },
  {
    id: 'generation_time',
    key: 'generation_time',
    title: 'Duration (s)',
    render: row => (row.generation_time != null ? row.generation_time.toFixed(2) : 'N/A'),
    visible: false,
  },
  {
    id: 'latency',
    key: 'latency',
    title: 'Latency (s)',
    render: row => (row.latency != null ? row.latency.toFixed(2) : 'N/A'),
    visible: false,
  },
  {
    id: 'http_user_agent',
    key: 'http_user_agent',
    title: 'Client',
    render: row => getUserAgentName(row.http_user_agent),
    visible: true,
  },
  {
    id: 'user_agent_raw',
    key: 'http_user_agent',
    title: 'User Agent (raw)',
    render: row => row.http_user_agent || 'N/A',
    visible: false,
  },
  {
    id: 'system_prompt_kind',
    key: 'system_prompt_kind',
    title: 'System Prompt',
    render: row => row.system_prompt_kind ?? 'N/A',
    visible: true,
  },
  { id: 'model', key: 'model', title: 'Model', render: row => row.model || 'N/A', visible: true },
  {
    id: 'requested_model',
    key: 'requested_model',
    title: 'Requested Model',
    render: row => row.requested_model || 'N/A',
    visible: false,
  },
  {
    id: 'cost',
    key: 'cost',
    title: 'Cost',
    render: row => formatMicrodollars(row.cost),
    visible: true,
  },
  {
    id: 'input_tokens',
    key: 'input_tokens',
    title: 'Tokens Inp',
    render: row => formatTokens(row.input_tokens),
    visible: true,
  },
  {
    id: 'output_tokens',
    key: 'output_tokens',
    title: 'Tokens Out',
    render: row => formatTokens(row.output_tokens),
    visible: true,
  },
  {
    id: 'cache_hit_tokens',
    key: 'cache_hit_tokens',
    title: 'Cache Read',
    render: row => formatTokens(row.cache_hit_tokens),
    visible: true,
  },
  {
    id: 'cache_write_tokens',
    key: 'cache_write_tokens',
    title: 'Cache Write',
    render: row => formatTokens(row.cache_write_tokens),
    visible: true,
  },
  {
    id: 'cache_discount',
    key: 'cache_discount',
    title: 'Cache Discount',
    render: row => (row.cache_discount != null ? formatMicrodollars(row.cache_discount) : 'N/A'),
    visible: false,
  },
  {
    id: 'market_cost',
    key: 'market_cost',
    title: 'Market Cost',
    render: row => (row.market_cost != null ? formatMicrodollars(row.market_cost) : 'N/A'),
    visible: false,
  },
  {
    id: 'non_inference_cost',
    key: 'non_inference_cost',
    title: 'Non-inference Cost',
    render: row =>
      row.non_inference_cost != null ? formatMicrodollars(row.non_inference_cost) : 'N/A',
    visible: false,
  },
  {
    id: 'is_free',
    key: 'is_free',
    title: 'Free',
    render: row => (row.is_free == null ? 'N/A' : row.is_free ? 'Yes' : 'No'),
    visible: false,
  },
  {
    id: 'http_x_vercel_ja4_digest',
    key: 'http_x_vercel_ja4_digest',
    title: 'JA4',
    render: row => (
      <span className={row.is_ja4_whitelisted ? 'bg-blue-500' : ''}>
        {row.http_x_vercel_ja4_digest || 'N/A'}
      </span>
    ),
    visible: false,
  },
  {
    id: 'http_x_forwarded_for',
    key: 'http_x_forwarded_for',
    title: 'IP Address',
    render: row => row.http_x_forwarded_for || 'N/A',
    visible: false,
  },
  {
    id: 'http_x_vercel_ip_city',
    key: 'http_x_vercel_ip_city',
    title: 'City',
    render: row => row.http_x_vercel_ip_city || 'N/A',
    visible: false,
  },
  {
    id: 'http_x_vercel_ip_country',
    key: 'http_x_vercel_ip_country',
    title: 'Country',
    render: row => row.http_x_vercel_ip_country || 'N/A',
    visible: false,
  },
  {
    id: 'has_tools',
    key: 'has_tools',
    title: 'Has Tools',
    render: row => (row.has_tools ? 'Yes' : 'No'),
    visible: false,
  },
  {
    id: 'has_error',
    key: 'has_error',
    title: 'Has Error',
    render: row => (row.has_error ? 'Yes' : 'No'),
    visible: false,
  },
  {
    id: 'status_code',
    key: 'status_code',
    title: 'Status Code',
    render: row => (row.status_code != null ? row.status_code.toString() : 'N/A'),
    visible: false,
  },
  {
    id: 'finish_reason',
    key: 'finish_reason',
    title: 'Finish Reason',
    render: row => row.finish_reason || 'N/A',
    visible: false,
  },
  {
    id: 'streamed',
    key: 'streamed',
    title: 'Streamed',
    render: row => (row.streamed ? 'Yes' : 'No'),
    visible: false,
  },
  {
    id: 'cancelled',
    key: 'cancelled',
    title: 'Cancelled',
    render: row => (row.cancelled ? 'Yes' : 'No'),
    visible: false,
  },
  {
    id: 'organization_id',
    key: 'organization_id',
    title: 'Organization ID',
    render: row => row.organization_id || 'N/A',
    visible: false,
  },
  {
    id: 'project_id',
    key: 'project_id',
    title: 'Project ID',
    render: row => row.project_id || 'N/A',
    visible: false,
  },
  {
    id: 'provider',
    key: 'provider',
    title: 'Provider',
    render: row => row.provider || 'N/A',
    visible: false,
  },
  {
    id: 'inference_provider',
    key: 'inference_provider',
    title: 'Inference Provider',
    render: row => row.inference_provider || 'N/A',
    visible: false,
  },
  {
    id: 'is_byok',
    key: 'is_byok',
    title: 'Is BYOK',
    render: row => (row.is_byok ? 'Yes' : 'No'),
    visible: false,
  },
  {
    id: 'is_user_byok',
    key: 'is_user_byok',
    title: 'Is User BYOK',
    render: row => (row.is_user_byok ? 'Yes' : 'No'),
    visible: false,
  },
  {
    id: 'editor_name',
    key: 'editor_name',
    title: 'Editor Name',
    render: row => row.editor_name || 'N/A',
    visible: false,
  },
  { id: 'id', key: 'id', title: 'ID', render: row => row.id, visible: false },
];

const dimensionLabels: Record<OtherDimension, string> = {
  organization: 'Organization',
  model: 'Model',
  feature: 'Feature',
};

type ViewMode = 'grouped' | 'sessions' | 'raw';

const viewLabels: Record<ViewMode, string> = {
  grouped: 'Grouped',
  sessions: 'By session',
  raw: 'Raw requests',
};

/** A relative window, or an explicit from/to range (sessions and raw views only). */
type RangeChoice = TimeWindow | 'custom';

/** Filter inputs as typed; `from` and `to` are `datetime-local` values in the admin's zone. */
type UsageFilterInputs = {
  from: string;
  to: string;
  model: string;
  minCost: string;
  maxCost: string;
  sessionId: string;
};

const EMPTY_FILTERS: UsageFilterInputs = {
  from: '',
  to: '',
  model: '',
  minCost: '',
  maxCost: '',
  sessionId: '',
};

function localInputToIso(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Query parameters for the sessions and raw views, which filter before loading. */
function filterParams(range: RangeChoice, filters: UsageFilterInputs): URLSearchParams {
  const params = new URLSearchParams();
  if (range === 'custom') {
    const from = localInputToIso(filters.from);
    const to = localInputToIso(filters.to);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
  } else {
    params.set('since', range);
  }
  for (const key of ['model', 'minCost', 'maxCost', 'sessionId'] as const) {
    const value = filters[key].trim();
    if (value) params.set(key, value);
  }
  return params;
}

function distinctClients(userAgents: string[]): string {
  const names = [...new Set(userAgents.map(agent => getUserAgentName(agent)))];
  return names.length > 0 ? names.join(', ') : 'Unknown';
}

export function UserAdminUsage({ id }: Pick<UserDetailProps, 'id'>) {
  const [timeGrouping, setTimeGrouping] = useState<TimeDimension>('day');
  const [range, setRange] = useState<RangeChoice>(DEFAULT_TIME_WINDOW);
  const [selected, setSelected] = useState<Record<OtherDimension, boolean>>({
    organization: false,
    model: false,
    feature: false,
  });
  const [view, setView] = useState<ViewMode>('grouped');
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  // Typed filters apply only on submit, so each keystroke does not start a query.
  const [draftFilters, setDraftFilters] = useState<UsageFilterInputs>(EMPTY_FILTERS);
  const [filters, setFilters] = useState<UsageFilterInputs>(EMPTY_FILTERS);
  // Uses only state setters, so the copy the column renderers capture stays valid.
  const showSession = (sessionId: string) => {
    setDraftFilters(prev => ({ ...prev, sessionId }));
    setFilters(prev => ({ ...prev, sessionId }));
    setView('raw');
    setCursorStack([]);
  };
  const [columns, setColumns] = useState(() => createMicrodollarUsageColumns(showSession));
  const [showColumnDropdown, setShowColumnDropdown] = useState(false);

  const page = cursorStack.length + 1;
  const cursor = cursorStack[cursorStack.length - 1];
  const dimensions = OTHER_DIMENSIONS.filter(key => selected[key]);
  const groupBy = [timeGrouping, ...dimensions].join(',');
  // The grouped view reads the daily rollups, which take only a relative window.
  const groupedWindow: TimeWindow = range === 'custom' ? DEFAULT_TIME_WINDOW : range;
  const filterQuery = filterParams(range, filters).toString();
  // A custom range loads nothing until a date is applied, so it never reads all history.
  const awaitingRange =
    view !== 'grouped' &&
    range === 'custom' &&
    !localInputToIso(filters.from) &&
    !localInputToIso(filters.to);
  const { data, error, isLoading } = useQuery<ApiResponse>({
    enabled: !awaitingRange,
    queryKey:
      view === 'grouped'
        ? ['admin-user-usage', id, 'grouped', groupedWindow, groupBy]
        : ['admin-user-usage', id, view, filterQuery, view === 'raw' ? page : 0, cursor],
    queryFn: async ({ signal }): Promise<ApiResponse> => {
      const userParam = `userId=${encodeURIComponent(id)}`;
      const rawParams = new URLSearchParams({ page: String(page), limit: '40' });
      if (cursor) rawParams.set('cursor', cursor);
      const endpoint =
        view === 'grouped'
          ? `/admin/api/users/heuristic-analysis/grouped?${userParam}&since=${groupedWindow}&groupBy=${groupBy}`
          : view === 'sessions'
            ? `/admin/api/users/heuristic-analysis/sessions?${userParam}&${filterQuery}`
            : `/admin/api/users/heuristic-analysis/raw?${userParam}&${filterQuery}&${rawParams}`;

      const response = await adminFetch(endpoint, { signal });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? 'Failed to fetch usage data');
      }

      return response.json() as Promise<ApiResponse>;
    },
  });

  const paginatedData = useMemo(() => {
    if (view === 'raw' && data && 'pagination' in data) {
      return data;
    }
    return null;
  }, [data, view]);

  const fmt = {
    currency: (d: number | null) => (d ? `$${d.toFixed(4)}` : '$0.0000'),
    number: (n: number | null) => (n ? n.toLocaleString() : '0'),
  };

  const setColumnVisibility = (columnId: string, visible: boolean) => {
    setColumns(prevColumns =>
      prevColumns.map(col => (col.id === columnId ? { ...col, visible } : col))
    );
  };

  const visibleColumns = columns.filter(col => col.visible);

  const toggleAllColumns = (visible: boolean) => {
    setColumns(prevColumns => prevColumns.map(col => ({ ...col, visible })));
  };

  const changeView = (next: ViewMode) => {
    setView(next);
    setCursorStack([]);
  };

  const timeGroupingControls = (
    <fieldset>
      <legend className="float-left text-sm font-medium">Time Grouping:</legend>
      {TIME_DIMENSIONS.map(option => (
        <label
          key={option}
          className="ml-4 inline-flex flex-row-reverse items-baseline gap-1.5 text-sm capitalize"
        >
          {option === 'total' ? 'Entire window' : option}

          <input
            type="radio"
            name="timeGrouping"
            value={option}
            checked={timeGrouping === option}
            onChange={() => setTimeGrouping(option)}
            className="h-4 w-4 self-center"
          />
        </label>
      ))}
    </fieldset>
  );
  const otherGroupingControls = (
    <div className="flex flex-wrap gap-x-6 gap-y-2">
      {OTHER_DIMENSIONS.map(key => (
        <label key={key} className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={selected[key]}
            onChange={e => setSelected({ ...selected, [key]: e.target.checked })}
            className="h-4 w-4"
          />
          <span className="text-sm">Group by {dimensionLabels[key]}</span>
        </label>
      ))}
    </div>
  );
  const timeWindowControls = (
    <label className="flex items-center gap-2">
      <span className="text-sm font-medium">Time window:</span>
      <select
        value={view === 'grouped' ? groupedWindow : range}
        onChange={e => {
          setRange(e.target.value as RangeChoice);
          setCursorStack([]);
        }}
        className="rounded border px-2 py-1 text-sm"
      >
        {TIME_WINDOW_OPTIONS.map(option => (
          <option key={option} value={option}>
            {option === 'all' ? 'All time' : `Last ${option}`}
          </option>
        ))}
        {view !== 'grouped' && <option value="custom">Custom range</option>}
      </select>
    </label>
  );
  const viewControls = (
    <div className="flex gap-1" role="group" aria-label="View">
      {(Object.keys(viewLabels) as ViewMode[]).map(mode => (
        <Button
          key={mode}
          size="sm"
          variant={view === mode ? 'default' : 'outline'}
          aria-pressed={view === mode}
          onClick={() => changeView(mode)}
        >
          {viewLabels[mode]}
        </Button>
      ))}
    </div>
  );

  const inputClass = 'rounded border px-2 py-1 text-sm';
  const filterControls = (
    <form
      className="flex flex-wrap items-end gap-3"
      onSubmit={e => {
        e.preventDefault();
        setFilters(draftFilters);
        setCursorStack([]);
      }}
    >
      {range === 'custom' && (
        <>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">From (local time)</span>
            <input
              type="datetime-local"
              step={1}
              value={draftFilters.from}
              onChange={e => setDraftFilters({ ...draftFilters, from: e.target.value })}
              className={inputClass}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">To</span>
            <input
              type="datetime-local"
              step={1}
              value={draftFilters.to}
              onChange={e => setDraftFilters({ ...draftFilters, to: e.target.value })}
              className={inputClass}
            />
          </label>
        </>
      )}
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Model</span>
        <input
          type="text"
          placeholder="exact served model"
          value={draftFilters.model}
          onChange={e => setDraftFilters({ ...draftFilters, model: e.target.value })}
          className={inputClass}
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Min cost ($)</span>
        <input
          type="number"
          min={0}
          step="any"
          placeholder="e.g. 0.000001"
          value={draftFilters.minCost}
          onChange={e => setDraftFilters({ ...draftFilters, minCost: e.target.value })}
          className={`${inputClass} w-32`}
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Max cost ($)</span>
        <input
          type="number"
          min={0}
          step="any"
          value={draftFilters.maxCost}
          onChange={e => setDraftFilters({ ...draftFilters, maxCost: e.target.value })}
          className={`${inputClass} w-32`}
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Session ID</span>
        <input
          type="text"
          value={draftFilters.sessionId}
          onChange={e => setDraftFilters({ ...draftFilters, sessionId: e.target.value })}
          className={inputClass}
        />
      </label>
      <Button type="submit" size="sm">
        Apply filters
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => {
          setDraftFilters(EMPTY_FILTERS);
          setFilters(EMPTY_FILTERS);
          setCursorStack([]);
        }}
      >
        Clear
      </Button>
    </form>
  );

  const emptyMessage =
    view === 'grouped' ? 'No usage data found for this user.' : 'No usage matches these filters.';

  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-xl font-semibold">Usage</h2>
      <div className="flex flex-wrap items-center gap-4">
        {timeWindowControls}
        {viewControls}
        {view === 'raw' && (
          <DropdownMenu open={showColumnDropdown} onOpenChange={setShowColumnDropdown}>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                Columns ({visibleColumns.length}/{columns.length})
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="max-h-96 overflow-y-auto">
              <DropdownMenuItem onClick={() => toggleAllColumns(true)}>
                <span className="text-sm">Show All</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => toggleAllColumns(false)}>
                <span className="text-sm">Hide All</span>
              </DropdownMenuItem>
              <div className="my-1 border-t"></div>
              {columns.map(column => (
                <DropdownMenuCheckboxItem
                  key={column.id}
                  checked={column.visible}
                  onCheckedChange={checked => {
                    setColumnVisibility(column.id, checked === true);
                  }}
                >
                  <span className="text-sm">{column.title}</span>
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {view === 'grouped' && timeGroupingControls}
      {view === 'grouped' && otherGroupingControls}
      {view === 'grouped' && data && 'coverage' in data && (
        <p className="text-muted-foreground text-sm">
          {data.coverage
            ? `Grouped usage covers ${formatUtcDateTime(data.coverage.startDate)} to ${formatUtcDateTime(data.coverage.endDate)} UTC. Switch to By session or Raw requests for usage outside this range.`
            : 'Grouped usage isn’t available yet. Switch to By session or Raw requests to see individual requests.'}{' '}
          Grouped totals exclude sales demo organizations.
        </p>
      )}
      {view !== 'grouped' && filterControls}
      {view === 'raw' && filters.sessionId.trim() && (
        <p className="text-sm">
          Showing session <code>{filters.sessionId.trim()}</code>, oldest request first.{' '}
          <button
            type="button"
            className="underline"
            onClick={() => {
              setDraftFilters(prev => ({ ...prev, sessionId: '' }));
              setFilters(prev => ({ ...prev, sessionId: '' }));
              setCursorStack([]);
            }}
          >
            Show all sessions
          </button>
        </p>
      )}

      <div className="mt-2">
        {awaitingRange ? (
          <p className="text-muted-foreground text-sm">
            Enter a From or To date and apply filters to load usage.
          </p>
        ) : isLoading ? (
          <p className="text-muted-foreground text-sm">Loading usage data...</p>
        ) : error ? (
          <p className="text-sm text-red-600">
            Failed to load usage data{error.message ? `: ${error.message}` : ''}
          </p>
        ) : !data || !('data' in data) || data.data.length === 0 ? (
          <p className="text-muted-foreground text-sm">{emptyMessage}</p>
        ) : view === 'raw' ? (
          /* Raw Data Table */
          <>
            <div className="overflow-x-auto">
              <table className="w-max text-sm">
                <thead>
                  <tr className="border-b">
                    {visibleColumns.map(column => (
                      <th key={column.id} className="px-1 text-left">
                        {column.title}
                      </th>
                    ))}
                    <th className="px-1 text-left">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {(data.data as UsageForTableDisplay[]).map(item => (
                    <tr key={item.id} className="border-b">
                      {visibleColumns.map(column => (
                        <td
                          key={column.id}
                          className="max-w-xs truncate px-1"
                          title={
                            HOVER_FULL_TEXT.has(column.id)
                              ? String(item[column.key] ?? 'N/A')
                              : undefined
                          }
                        >
                          {column.render(item)}
                        </td>
                      ))}
                      <td className="px-1">
                        <CopyJsonButton rawData={item} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {paginatedData && (
              <div className="mt-4 flex">
                <p className="text-muted-foreground text-sm">
                  Page {paginatedData.pagination.page}
                </p>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setCursorStack(stack => stack.slice(0, -1))}
                    disabled={paginatedData.pagination.page <= 1 || cursorStack.length === 0}
                  >
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const nextCursor = paginatedData.pagination.nextCursor;
                      if (!nextCursor) return;
                      setCursorStack(stack => [...stack, nextCursor]);
                    }}
                    disabled={
                      !paginatedData.pagination.hasMore || !paginatedData.pagination.nextCursor
                    }
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </>
        ) : view === 'sessions' ? (
          /* Sessions Table */
          <div className="overflow-x-auto">
            {'truncated' in data && data.truncated && (
              <p className="text-muted-foreground mb-2 text-sm">
                Showing only the {data.data.length} most recent sessions. Narrow the time window or
                filters.
              </p>
            )}
            <table className="w-max text-sm">
              <thead>
                <tr className="border-b">
                  <th className="px-1 text-left">Session</th>
                  <th className="px-1 text-left">First request (UTC)</th>
                  <th className="px-1 text-left">Last request (UTC)</th>
                  <th className="px-1 text-right">Requests</th>
                  <th className="px-1 text-right">Cost</th>
                  <th className="px-1 text-right">Input Tokens</th>
                  <th className="px-1 text-right">Output Tokens</th>
                  <th className="px-1 text-right">Cache Read</th>
                  <th className="px-1 text-right">Cache Write</th>
                  <th className="px-1 text-left">Models</th>
                  <th className="px-1 text-left">Clients</th>
                </tr>
              </thead>
              <tbody>
                {(data.data as SessionSummary[]).map(session => {
                  const { sessionId } = session;
                  return (
                    <tr key={JSON.stringify(session.sessionId)} className="border-b">
                      <td className="max-w-xs truncate px-1" title={session.sessionId ?? undefined}>
                        {sessionId ? (
                          <button
                            type="button"
                            className="underline decoration-dotted"
                            title="Show this session's requests, in order"
                            onClick={() => showSession(sessionId)}
                          >
                            {sessionId}
                          </button>
                        ) : (
                          <span className="text-muted-foreground">No session</span>
                        )}
                      </td>
                      <td className="px-1">
                        {session.firstAt ? formatUtcDateTime(session.firstAt) : 'N/A'}
                      </td>
                      <td className="px-1">
                        {session.lastAt ? formatUtcDateTime(session.lastAt) : 'N/A'}
                      </td>
                      <td className="px-1 text-right">{fmt.number(session.count)}</td>
                      <td className="px-1 text-right">
                        {formatMicrodollars(session.costDollars * 1_000_000)}
                      </td>
                      <td className="px-1 text-right">{fmt.number(session.inputTokens)}</td>
                      <td className="px-1 text-right">{fmt.number(session.outputTokens)}</td>
                      <td className="px-1 text-right">{fmt.number(session.cacheHitTokens)}</td>
                      <td className="px-1 text-right">{fmt.number(session.cacheWriteTokens)}</td>
                      <td className="max-w-sm px-1 wrap-anywhere">
                        {session.models.join(', ') || 'N/A'}
                      </td>
                      <td
                        className="max-w-sm px-1 wrap-anywhere"
                        title={session.userAgents.join('\n') || undefined}
                      >
                        {distinctClients(session.userAgents)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          /* Grouped Data Table */
          <div className="overflow-x-auto">
            {'truncated' in data && data.truncated && (
              <p className="text-muted-foreground mb-2 text-sm">
                Showing only the first {data.data.length} groups. Narrow the time window or select
                fewer grouping keys.
              </p>
            )}
            <table className="w-max text-sm">
              <thead>
                <tr className="border-b">
                  {timeGrouping !== 'total' && (
                    <th className="px-1 text-left">{bucketLabels[timeGrouping]} (UTC)</th>
                  )}
                  {dimensions.map(key => (
                    <th key={key} className="px-1 text-left">
                      {dimensionLabels[key]}
                    </th>
                  ))}
                  <th className="px-1 text-right">Total Records</th>
                  <th className="px-1 text-right">Total Cost</th>
                  <th className="px-1 text-right">Input Tokens</th>
                  <th className="px-1 text-right">Output Tokens</th>
                </tr>
              </thead>
              <tbody>
                {(data.data as GroupedData[]).map(item => {
                  const { groups } = item;
                  return (
                    <tr key={JSON.stringify(groups)} className="border-b">
                      {timeGrouping !== 'total' && (
                        <td className="px-1">{formatBucket(groups[timeGrouping], timeGrouping)}</td>
                      )}
                      {dimensions.map(key => (
                        <td key={key} className="max-w-sm px-1 wrap-anywhere">
                          {groups[key] ?? (key === 'organization' ? 'Personal' : 'N/A')}
                        </td>
                      ))}
                      <td className="px-1 text-right">{fmt.number(item.count)}</td>
                      <td className="px-1 text-right">{fmt.currency(item.costDollars)}</td>
                      <td className="px-1 text-right">{fmt.number(item.inputTokens)}</td>
                      <td className="px-1 text-right">{fmt.number(item.outputTokens)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
