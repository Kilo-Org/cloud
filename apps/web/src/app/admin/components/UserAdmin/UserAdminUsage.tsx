'use client';

import { adminFetch } from '@/lib/admin/admin-fetch';

import { Button } from '@/components/ui/button';
import { useQuery } from '@tanstack/react-query';
import { useState, useMemo } from 'react';
import type {
  ApiResponse,
  GroupByDimension,
  GroupedData,
  TimeWindow,
  UsageForTableDisplay,
} from '../../api/users/heuristic-analysis/types';
import { DEFAULT_TIME_WINDOW, TIME_WINDOW_OPTIONS } from '../../api/users/heuristic-analysis/types';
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

const createMicrodollarUsageColumns = (): TableColumn<UsageForTableDisplay>[] => [
  {
    key: 'created_at',
    title: 'Created At',
    render: row => (row.created_at ? new Date(row.created_at).toISOString() : 'N/A'),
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

type UserAdminUsageProps = {
  id: string;
  organizations: { id: string; name: string }[];
};

export function UserAdminUsage({ id, organizations }: UserAdminUsageProps) {
  const [scope, setScope] = useState('all');
  const [timeGrouping, setTimeGrouping] = useState<'day' | 'week' | 'month'>('day');
  const [timeWindow, setTimeWindow] = useState<TimeWindow>(DEFAULT_TIME_WINDOW);
  const [includeFeature, setIncludeFeature] = useState(false);
  const [includeModel, setIncludeModel] = useState(false);
  const [showRawData, setShowRawData] = useState(false);
  const [page, setPage] = useState(1);
  const [columns, setColumns] = useState(() => createMicrodollarUsageColumns());
  const [showColumnDropdown, setShowColumnDropdown] = useState(false);

  const buildGroupBy = () => {
    const dimensions: GroupByDimension[] = [timeGrouping];
    if (includeModel) dimensions.push('model');
    if (includeFeature) dimensions.push('feature');
    return dimensions.join(',');
  };

  const groupBy = buildGroupBy();
  const { data, error, isLoading } = useQuery<ApiResponse>({
    queryKey: showRawData
      ? ['admin-user-usage', id, 'raw', scope, timeWindow, page]
      : ['admin-user-usage', id, 'grouped', scope, timeWindow, groupBy],
    queryFn: async ({ signal }): Promise<ApiResponse> => {
      const params = new URLSearchParams({ userId: id, scope, since: timeWindow });
      const endpoint = showRawData
        ? `/admin/api/users/heuristic-analysis/raw?${params}&page=${page}&limit=40`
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
    date: (s: string | null) => (s ? new Date(s).toISOString() : 'N/A'),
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
      {(['day', 'week', 'month'] as const).map(option => (
        <label
          key={option}
          className="ml-4 inline-flex flex-row-reverse items-baseline gap-1.5 text-sm capitalize"
        >
          {option}

          <input
            type="radio"
            name="timeGrouping"
            value={option}
            checked={timeGrouping === option}
            onChange={e => setTimeGrouping(e.target.value as 'day' | 'week' | 'month')}
            className="h-4 w-4 self-center"
          />
        </label>
      ))}
    </fieldset>
  );
  const otherGroupingControls = (
    <div className="flex gap-6">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={includeModel}
          onChange={e => setIncludeModel(e.target.checked)}
          className="h-4 w-4"
        />
        <span className="text-sm">Group by Model</span>
      </label>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={includeFeature}
          onChange={e => setIncludeFeature(e.target.checked)}
          className="h-4 w-4"
        />
        <span className="text-sm">Group by Feature</span>
      </label>
    </div>
  );
  const timeWindowControls = (
    <label className="flex items-center gap-2">
      <span className="text-sm font-medium">Time window:</span>
      <select
        value={timeWindow}
        onChange={e => {
          setTimeWindow(e.target.value as TimeWindow);
          setPage(1);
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
        <label className="flex min-w-0 max-w-full items-center gap-2">
          <span className="text-sm font-medium">Organization:</span>
          <select
            value={scope}
            onChange={e => {
              setScope(e.target.value);
              setPage(1);
            }}
            className="min-w-0 max-w-xl rounded border px-2 py-1 text-sm"
          >
            <option value="all">All usage</option>
            <option value="personal">Personal usage</option>
            {organizations.map(org => (
              <option key={org.id} value={org.id}>
                {org.name} ({org.id})
              </option>
            ))}
          </select>
        </label>
        {timeWindowControls}
        <Button
          variant={showRawData ? 'default' : 'outline'}
          size="sm"
          onClick={() => {
            setShowRawData(!showRawData);
            setPage(1); // Reset pagination when switching views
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
            ? `Grouped usage covers ${data.coverage.startDate} until ${data.coverage.endDate}; usage outside that window appears only in the raw data.`
            : 'Grouped usage has not been built yet; usage appears only in the raw data.'}{' '}
          Usage in sales demo organizations is not included.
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
                    onClick={() => setPage(p => Math.max(1, p - 1))}
                    disabled={paginatedData.pagination.page <= 1}
                  >
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setPage(p => p + 1)}
                    disabled={!paginatedData.pagination.hasMore}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </>
        ) : (
          /* Grouped Data Table */
          <div>
            {'truncated' in data && data.truncated && (
              <p className="text-muted-foreground mb-2 text-sm">
                Showing only the {data.data.length} most recent groups.
              </p>
            )}
            <table className="w-max text-sm">
              <thead>
                <tr className="border-b">
                  <th className="px-1 text-left">
                    {timeGrouping.charAt(0).toUpperCase() + timeGrouping.slice(1)}
                  </th>
                  {includeModel && <th className="px-1 text-left">Model</th>}
                  {includeFeature && <th className="px-1 text-left">Feature</th>}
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
                      <td className="px-1">{groups[timeGrouping] || 'N/A'}</td>
                      {includeModel && <td className="px-1">{groups.model || 'N/A'}</td>}
                      {includeFeature && <td className="px-1">{groups.feature || 'N/A'}</td>}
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
