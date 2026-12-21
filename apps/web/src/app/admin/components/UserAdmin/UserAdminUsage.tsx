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

type TableColumn<T> = {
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

const createMicrodollarUsageColumns = (): TableColumn<UsageForTableDisplay>[] => [
  {
    key: 'created_at',
    title: 'Created at (UTC)',
    render: row => (row.created_at ? formatUtcDateTime(row.created_at, 'millisecond') : 'N/A'),
    visible: true,
  },
  {
    key: 'generation_time',
    title: 'Duration (s)',
    render: row => (row.generation_time != null ? row.generation_time.toFixed(2) : 'N/A'),
    visible: true,
  },
  {
    key: 'latency',
    title: 'Latency (s)',
    render: row => (row.latency != null ? row.latency.toFixed(2) : 'N/A'),
    visible: false,
  },
  {
    key: 'http_user_agent',
    title: 'User Agent',
    render: row => row.http_user_agent || 'N/A',
    visible: true,
  },
  {
    key: 'system_prompt_kind',
    title: 'System Prompt',
    render: row => row.system_prompt_kind ?? 'N/A',
    visible: true,
  },
  { key: 'model', title: 'Model', render: row => row.model || 'N/A', visible: true },
  {
    key: 'requested_model',
    title: 'Requested Model',
    render: row => row.requested_model || 'N/A',
    visible: false,
  },
  {
    key: 'cost',
    title: 'Cost',
    render: row => (row.cost ? `$${(row.cost / 1_000_000).toFixed(4)}` : '$0.0000'),
    visible: true,
  },
  {
    key: 'input_tokens',
    title: 'Tokens Inp',
    render: row => (row.input_tokens ?? 0).toLocaleString(),
    visible: true,
  },
  {
    key: 'output_tokens',
    title: 'Tokens Out',
    render: row => (row.output_tokens ?? 0).toLocaleString(),
    visible: true,
  },
  {
    key: 'http_x_vercel_ja4_digest',
    title: 'JA4',
    render: row => (
      <span className={row.is_ja4_whitelisted ? 'bg-blue-500' : ''}>
        {row.http_x_vercel_ja4_digest || 'N/A'}
      </span>
    ),
    visible: true,
  },
  {
    key: 'cache_write_tokens',
    title: 'Cache Write Tokens',
    render: row => (row.cache_write_tokens ?? 0).toLocaleString(),
    visible: false,
  },
  {
    key: 'cache_hit_tokens',
    title: 'Cache Hit Tokens',
    render: row => (row.cache_hit_tokens ?? 0).toLocaleString(),
    visible: false,
  },
  {
    key: 'http_x_forwarded_for',
    title: 'IP Address',
    render: row => row.http_x_forwarded_for || 'N/A',
    visible: false,
  },
  {
    key: 'http_x_vercel_ip_city',
    title: 'City',
    render: row => row.http_x_vercel_ip_city || 'N/A',
    visible: false,
  },
  {
    key: 'http_x_vercel_ip_country',
    title: 'Country',
    render: row => row.http_x_vercel_ip_country || 'N/A',
    visible: false,
  },
  {
    key: 'has_tools',
    title: 'Has Tools',
    render: row => (row.has_tools ? 'Yes' : 'No'),
    visible: false,
  },
  {
    key: 'has_error',
    title: 'Has Error',
    render: row => (row.has_error ? 'Yes' : 'No'),
    visible: false,
  },
  {
    key: 'status_code',
    title: 'Status Code',
    render: row => (row.status_code != null ? row.status_code.toString() : 'N/A'),
    visible: false,
  },
  {
    key: 'finish_reason',
    title: 'Finish Reason',
    render: row => row.finish_reason || 'N/A',
    visible: false,
  },
  {
    key: 'streamed',
    title: 'Streamed',
    render: row => (row.streamed ? 'Yes' : 'No'),
    visible: false,
  },
  {
    key: 'cancelled',
    title: 'Cancelled',
    render: row => (row.cancelled ? 'Yes' : 'No'),
    visible: false,
  },
  {
    key: 'organization_id',
    title: 'Organization ID',
    render: row => row.organization_id || 'N/A',
    visible: false,
  },
  {
    key: 'project_id',
    title: 'Project ID',
    render: row => row.project_id || 'N/A',
    visible: false,
  },
  { key: 'provider', title: 'Provider', render: row => row.provider || 'N/A', visible: false },
  {
    key: 'inference_provider',
    title: 'Inference Provider',
    render: row => row.inference_provider || 'N/A',
    visible: false,
  },
  {
    key: 'is_byok',
    title: 'Is BYOK',
    render: row => (row.is_byok ? 'Yes' : 'No'),
    visible: false,
  },
  {
    key: 'is_user_byok',
    title: 'Is User BYOK',
    render: row => (row.is_user_byok ? 'Yes' : 'No'),
    visible: false,
  },
  {
    key: 'editor_name',
    title: 'Editor Name',
    render: row => row.editor_name || 'N/A',
    visible: false,
  },
  { key: 'id', title: 'ID', render: row => row.id, visible: false },
  {
    key: 'session_id',
    title: 'Session',
    render: row => row.session_id || 'N/A',
    visible: true,
  },
];

const dimensionLabels: Record<OtherDimension, string> = {
  organization: 'Organization',
  model: 'Model',
  feature: 'Feature',
};

export function UserAdminUsage({ id }: Pick<UserDetailProps, 'id'>) {
  const [timeGrouping, setTimeGrouping] = useState<TimeDimension>('day');
  const [timeWindow, setTimeWindow] = useState<TimeWindow>(DEFAULT_TIME_WINDOW);
  const [selected, setSelected] = useState<Record<OtherDimension, boolean>>({
    organization: false,
    model: false,
    feature: false,
  });
  const [showRawData, setShowRawData] = useState(false);
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [columns, setColumns] = useState(() => createMicrodollarUsageColumns());
  const [showColumnDropdown, setShowColumnDropdown] = useState(false);

  const page = cursorStack.length + 1;
  const cursor = cursorStack[cursorStack.length - 1];
  const dimensions = OTHER_DIMENSIONS.filter(key => selected[key]);
  const groupBy = [timeGrouping, ...dimensions].join(',');
  const { data, error, isLoading } = useQuery<ApiResponse>({
    queryKey: showRawData
      ? ['admin-user-usage', id, 'raw', timeWindow, page, cursor]
      : ['admin-user-usage', id, 'grouped', timeWindow, groupBy],
    queryFn: async ({ signal }): Promise<ApiResponse> => {
      const params = new URLSearchParams({ userId: id, since: timeWindow });
      if (showRawData) {
        params.set('page', String(page));
        params.set('limit', '40');
        if (cursor) params.set('cursor', cursor);
      }
      const endpoint = showRawData
        ? `/admin/api/users/heuristic-analysis/raw?${params}`
        : `/admin/api/users/heuristic-analysis/grouped?${params}&groupBy=${groupBy}`;

      const response = await adminFetch(endpoint, { signal });
      if (!response.ok) {
        throw new Error('Failed to fetch usage data');
      }

      return response.json() as Promise<ApiResponse>;
    },
  });

  const paginatedData = useMemo(() => {
    if (showRawData && data && 'pagination' in data) {
      return data;
    }
    return null;
  }, [data, showRawData]);

  const fmt = {
    currency: (d: number | null) => (d ? `$${d.toFixed(4)}` : '$0.0000'),
    number: (n: number | null) => (n ? n.toLocaleString() : '0'),
  };

  const setColumnVisibility = (columnKey: keyof UsageForTableDisplay, visible: boolean) => {
    setColumns(prevColumns =>
      prevColumns.map(col => (col.key === columnKey ? { ...col, visible } : col))
    );
  };

  const visibleColumns = columns.filter(col => col.visible);

  const toggleAllColumns = (visible: boolean) => {
    setColumns(prevColumns => prevColumns.map(col => ({ ...col, visible })));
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
        value={timeWindow}
        onChange={e => {
          setTimeWindow(e.target.value as TimeWindow);
          setCursorStack([]);
        }}
        className="rounded border px-2 py-1 text-sm"
      >
        {TIME_WINDOW_OPTIONS.map(option => (
          <option key={option} value={option}>
            {option === 'all' ? 'All time' : `Last ${option}`}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-xl font-semibold">Usage</h2>
      <div className="flex flex-wrap items-center gap-4">
        {timeWindowControls}
        <Button
          variant={showRawData ? 'default' : 'outline'}
          size="sm"
          onClick={() => {
            setShowRawData(!showRawData);
            setCursorStack([]); // Reset pagination when switching views
          }}
        >
          {showRawData ? 'Show Grouped Data' : 'Show Raw Data (disable grouping)'}
        </Button>
        {showRawData && (
          <>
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
                    key={String(column.key)}
                    checked={column.visible}
                    onCheckedChange={checked => {
                      setColumnVisibility(column.key, checked === true);
                    }}
                  >
                    <span className="text-sm">{column.title}</span>
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </div>
      {!showRawData && timeGroupingControls}
      {!showRawData && otherGroupingControls}
      {!showRawData && data && 'coverage' in data && (
        <p className="text-muted-foreground text-sm">
          {data.coverage
            ? `Grouped usage covers ${formatUtcDateTime(data.coverage.startDate)} to ${formatUtcDateTime(data.coverage.endDate)} UTC. Switch to raw data for requests outside this range.`
            : 'Grouped usage isn’t available yet. Switch to raw data to see individual requests.'}{' '}
          Grouped totals exclude sales demo organizations.
        </p>
      )}

      <div className="mt-2">
        {isLoading ? (
          <p className="text-muted-foreground text-sm">Loading usage data...</p>
        ) : error ? (
          <p className="text-sm text-red-600">Failed to load usage data</p>
        ) : !data || !('data' in data) || data.data.length === 0 ? (
          <p className="text-muted-foreground text-sm">No usage data found for this user.</p>
        ) : showRawData ? (
          /* Raw Data Table */
          <>
            <div>
              <table className="w-max text-sm">
                <thead>
                  <tr className="border-b">
                    {visibleColumns.map(column => (
                      <th key={String(column.key)} className="px-1 text-left">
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
                          key={String(column.key)}
                          className="max-w-xs truncate px-1"
                          title={
                            column.key === 'http_user_agent'
                              ? (item[column.key] as string) || 'N/A'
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
