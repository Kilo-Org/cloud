'use client';

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import { extractRepoName, normalizeGithubUrl, parseCsv, type CsvRow, type SkippedRow } from './csv';
import { downloadCsv, parseCsvRecords } from '@/lib/admin-csv';
import { adminFetch } from '@/lib/admin/admin-fetch';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { toast } from 'sonner';
import { useDebouncedValue } from '@/components/organizations/guardrails/mcp-and-skills/use-debounced-value';
import { getTierName, skippedRowsCsv } from './export-csv';
import {
  OSS_TIERS,
  OSS_TIER_CONFIG,
  getOssTierName,
  normalizeOssCreditsForTier,
  ossTierAllowsCredits,
  serializeOssSponsorshipListFilters,
  type OssSponsorshipListFilters,
  type OssSponsorshipSortDirection,
  type OssSponsorshipSortField,
  type OssTier,
} from '@/lib/oss-sponsorship/constants';
import {
  Upload,
  FileSpreadsheet,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Search,
  Plus,
  Download,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  X,
} from 'lucide-react';

type ImportResult = {
  email: string;
  orgId: string | null;
  success: boolean;
  error?: string;
};

type ViewerProps = {
  viewerKey: string | undefined;
  viewerEpoch: number;
  isViewerCurrent: (viewerKey: string | undefined, viewerEpoch: number) => boolean;
};

function CsvUploadSection({ viewerKey, viewerEpoch, isViewerCurrent }: ViewerProps) {
  const trpc = useTRPC();
  const [isDragging, setIsDragging] = useState(false);
  const [parsedRows, setParsedRows] = useState<CsvRow[]>([]);
  const [skippedRows, setSkippedRows] = useState<SkippedRow[]>([]);
  const [importResults, setImportResults] = useState<ImportResult[] | null>(null);

  const processOssCsvMutation = useMutation(
    trpc.admin.ossSponsorship.processOssCsv.mutationOptions({
      onSuccess: results => {
        if (!isViewerCurrent(viewerKey, viewerEpoch)) return;
        setImportResults(results);
        const successCount = results.filter(r => r.success).length;
        const failCount = results.length - successCount;
        if (failCount === 0) {
          toast.success(`Successfully imported ${successCount} sponsorships`);
        } else {
          toast.warning(`Imported ${successCount} sponsorships, ${failCount} failed`);
        }
      },
      onError: error => {
        if (!isViewerCurrent(viewerKey, viewerEpoch)) return;
        toast.error(error.message || 'Failed to process CSV');
      },
    })
  );

  const handleFile = useCallback(
    (file: File) => {
      setImportResults(null);
      const reader = new FileReader();
      reader.onload = e => {
        if (!isViewerCurrent(viewerKey, viewerEpoch)) return;
        const text = e.target?.result as string;
        const { rows, skippedRows: skipped } = parseCsv(text);
        setParsedRows(rows);
        setSkippedRows(skipped);
      };
      reader.readAsText(file);
    },
    [isViewerCurrent, viewerKey, viewerEpoch]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      const file = e.dataTransfer.files[0];
      if (file) handleFile(file);
    },
    [handleFile]
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) handleFile(file);
    },
    [handleFile]
  );

  const handleImport = () => {
    if (parsedRows.length === 0) return;
    processOssCsvMutation.mutate(
      parsedRows.map(row => ({
        ...row,
        creditsDollars: normalizeOssCreditsForTier(row.tier, row.creditsDollars),
      }))
    );
  };

  const handleClear = () => {
    setParsedRows([]);
    setSkippedRows([]);
    setImportResults(null);
  };

  const handleDownloadSkipped = () => {
    if (skippedRows.length === 0) return;
    downloadCsv(skippedRowsCsv(skippedRows), 'skipped-rows.csv');
  };

  const getRepoName = (githubUrl: string) => extractRepoName(githubUrl) || 'Unknown';

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Upload className="h-5 w-5" />
          CSV Import
        </CardTitle>
        <CardDescription>
          Upload a CSV file with 4 columns: GitHub URL, email, credits (USD), tier (1, 2, or 3). The
          organization name will be extracted from the GitHub repository name.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Drop zone */}
        <div
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          className={`relative flex min-h-[150px] cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed transition-colors ${
            isDragging
              ? 'border-primary bg-primary/5'
              : 'border-muted-foreground/25 hover:border-muted-foreground/50'
          }`}
        >
          <FileSpreadsheet className="text-muted-foreground mb-2 h-10 w-10" />
          <p className="text-muted-foreground text-sm">Drop CSV file here or click to browse</p>
          <Input
            type="file"
            accept=".csv,text/csv"
            aria-label="Upload OSS CSV file"
            onChange={handleInputChange}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          />
        </div>

        {/* Skipped rows */}
        {skippedRows.length > 0 && (
          <div className="border-destructive/50 bg-destructive/10 rounded-lg border p-4">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-destructive flex items-center gap-2 font-medium">
                <AlertCircle className="h-4 w-4" />
                Skipped rows ({skippedRows.length})
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={handleDownloadSkipped}
                className="text-destructive border-destructive/50 hover:bg-destructive/10"
              >
                <Download className="mr-1 h-4 w-4" />
                Download Skipped
              </Button>
            </div>
            <ul className="text-muted-foreground list-disc pl-5 text-sm">
              {skippedRows.slice(0, 5).map((row, i) => (
                <li key={i}>
                  Line {row.lineNumber}: {row.reason}
                </li>
              ))}
              {skippedRows.length > 5 && <li>...and {skippedRows.length - 5} more</li>}
            </ul>
          </div>
        )}

        {/* Preview table */}
        {parsedRows.length > 0 && !importResults && (
          <div className="space-y-4">
            <p className="text-sm font-medium">Preview ({parsedRows.length} rows)</p>
            <div className="max-h-[300px] overflow-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Org Name (from GitHub)</TableHead>
                    <TableHead>Email</TableHead>
                    <TableHead>Credits ($)</TableHead>
                    <TableHead>Tier</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {parsedRows.map((row, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        <div className="space-y-1">
                          <p className="font-medium">{getRepoName(row.githubUrl)}</p>
                          <p
                            className="text-muted-foreground truncate text-xs"
                            title={row.githubUrl}
                          >
                            {row.githubUrl}
                          </p>
                        </div>
                      </TableCell>
                      <TableCell className="font-mono text-sm">{row.email}</TableCell>
                      <TableCell>
                        ${normalizeOssCreditsForTier(row.tier, row.creditsDollars).toFixed(2)}
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary">{getOssTierName(row.tier)}</Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div className="flex gap-2">
              <Button onClick={handleImport} disabled={processOssCsvMutation.isPending}>
                {processOssCsvMutation.isPending
                  ? 'Importing...'
                  : `Import ${parsedRows.length} Sponsorships`}
              </Button>
              <Button
                variant="outline"
                onClick={handleClear}
                disabled={processOssCsvMutation.isPending}
              >
                Clear
              </Button>
            </div>
          </div>
        )}

        {/* Import results */}
        {importResults && (
          <div className="space-y-4">
            <p className="text-sm font-medium">Import Results</p>
            <div className="max-h-[300px] overflow-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Status</TableHead>
                    <TableHead>Email</TableHead>
                    <TableHead>Organization ID</TableHead>
                    <TableHead>Error</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {importResults.map((result, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        {result.success ? (
                          <CheckCircle2 className="h-5 w-5 text-green-500" />
                        ) : (
                          <XCircle className="text-destructive h-5 w-5" />
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-sm">{result.email}</TableCell>
                      <TableCell>
                        {result.orgId ? (
                          <Link
                            href={`/admin/organizations/${result.orgId}`}
                            className="font-mono text-sm text-blue-400 hover:underline"
                          >
                            {result.orgId.slice(0, 8)}...
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-destructive text-sm">
                        {result.error || ''}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <Button variant="outline" onClick={handleClear}>
              Clear & Upload New
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

type SearchResult = {
  id: string;
  name: string;
  plan: string;
  requireSeats: boolean;
  suppressTrialMessaging: boolean;
};

type SelectedOrg = SearchResult | null;

type SearchSectionProps = ViewerProps & { viewerActive: boolean };

export function AddExistingOrgSection({
  viewerActive,
  viewerKey,
  viewerEpoch,
  isViewerCurrent,
}: SearchSectionProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedOrg, setSelectedOrg] = useState<SelectedOrg>(null);
  const [tier, setTier] = useState<OssTier>(1);
  const [monthlyTopUpDollars, setMonthlyTopUpDollars] = useState<number>(100);
  const [addInitialGrant, setAddInitialGrant] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const allowsCredits = ossTierAllowsCredits(tier);
  const effectiveMonthlyTopUpDollars = normalizeOssCreditsForTier(tier, monthlyTopUpDollars);
  const effectiveAddInitialGrant = effectiveMonthlyTopUpDollars > 0 && addInitialGrant;

  const trimmedSearchQuery = searchQuery.trim();
  const debouncedSearchQuery = useDebouncedValue(trimmedSearchQuery, 300);
  const isSearchQueryDebouncing = debouncedSearchQuery !== trimmedSearchQuery;

  const searchQueryOptions = trpc.admin.ossSponsorship.searchOrganizations.queryOptions(
    { query: debouncedSearchQuery },
    {
      enabled: viewerActive && debouncedSearchQuery.length >= 2 && trimmedSearchQuery.length >= 2,
    }
  );
  const { data: searchResults = [], isLoading: isSearching } = useQuery(searchQueryOptions);

  const addToOssMutation = useMutation(
    trpc.admin.ossSponsorship.addExistingOrgToOss.mutationOptions({
      onSuccess: result => {
        if (!isViewerCurrent(viewerKey, viewerEpoch)) return;
        const initialGrantMsg = result.addInitialGrant
          ? `, $${result.monthlyTopUpDollars} initial credits`
          : '';
        toast.success(
          `Added ${selectedOrg?.name ?? 'organization'} to OSS program (Tier ${result.tier}${initialGrantMsg}, $${result.monthlyTopUpDollars}/mo top-up)`
        );
        setDialogOpen(false);
        setSelectedOrg(null);
        setSearchQuery('');
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.ossSponsorship.listOssSponsorships.queryKey(),
        });
      },
      onError: error => {
        if (!isViewerCurrent(viewerKey, viewerEpoch)) return;
        toast.error(error.message || 'Failed to add organization to OSS program');
      },
    })
  );

  const handleSelectOrg = (org: SearchResult) => {
    setSelectedOrg(org);
    setDialogOpen(true);
  };

  const handleConfirmAdd = () => {
    if (!selectedOrg) return;
    addToOssMutation.mutate({
      organizationId: selectedOrg.id,
      tier,
      monthlyTopUpDollars: effectiveMonthlyTopUpDollars,
      addInitialGrant: effectiveAddInitialGrant,
    });
  };

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Search className="h-5 w-5" />
            Add Existing Organization to OSS Program
          </CardTitle>
          <CardDescription>
            Search for an existing organization to add to the OSS sponsorship program
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Input
              type="text"
              placeholder="Search by organization name or ID..."
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="max-w-md"
            />
            {trimmedSearchQuery.length > 0 && trimmedSearchQuery.length < 2 && (
              <p className="text-muted-foreground text-sm">Type at least 2 characters to search</p>
            )}
          </div>

          {trimmedSearchQuery.length >= 2 && (isSearching || isSearchQueryDebouncing) && (
            <div className="text-muted-foreground py-4 text-sm">Searching...</div>
          )}

          {!isSearching &&
            !isSearchQueryDebouncing &&
            trimmedSearchQuery.length >= 2 &&
            searchResults.length === 0 && (
              <div className="text-muted-foreground py-4 text-sm">
                No organizations found matching &quot;{trimmedSearchQuery}&quot;
              </div>
            )}

          {!isSearchQueryDebouncing &&
            trimmedSearchQuery.length >= 2 &&
            searchResults.length > 0 && (
              <div className="overflow-auto rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Organization Name</TableHead>
                      <TableHead>Plan</TableHead>
                      <TableHead>Require Seats</TableHead>
                      <TableHead>Suppress Trial</TableHead>
                      <TableHead>Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {searchResults.map(org => (
                      <TableRow key={org.id}>
                        <TableCell>
                          <div className="space-y-1">
                            <p className="font-medium">{org.name}</p>
                            <p className="text-muted-foreground font-mono text-xs">
                              {org.id.slice(0, 8)}...
                            </p>
                          </div>
                        </TableCell>
                        <TableCell>
                          <Badge variant={org.plan === 'enterprise' ? 'default' : 'secondary'}>
                            {org.plan}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <Badge variant={org.requireSeats ? 'secondary' : 'outline'}>
                            {org.requireSeats ? 'Yes' : 'No'}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <Badge variant={org.suppressTrialMessaging ? 'outline' : 'secondary'}>
                            {org.suppressTrialMessaging ? 'Yes' : 'No'}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <Button size="sm" variant="outline" onClick={() => handleSelectOrg(org)}>
                            <Plus className="mr-1 h-4 w-4" />
                            Add to OSS
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
        </CardContent>
      </Card>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add to OSS Program</DialogTitle>
            <DialogDescription>
              Configure the OSS sponsorship settings for{' '}
              <span className="font-semibold">{selectedOrg?.name}</span>
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="tier">Sponsorship Tier</Label>
              <select
                id="tier"
                value={tier}
                onChange={e => setTier(Number(e.target.value) as OssTier)}
                className="bg-background border-input w-full rounded-md border px-3 py-2"
              >
                {OSS_TIERS.map(value => (
                  <option key={value} value={value}>
                    {OSS_TIER_CONFIG[value].name} (Tier {value})
                  </option>
                ))}
              </select>
            </div>

            {allowsCredits && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="monthlyTopUp">Monthly Top-up (USD)</Label>
                  <Input
                    id="monthlyTopUp"
                    type="number"
                    min={0}
                    step={1}
                    value={monthlyTopUpDollars}
                    onChange={e => setMonthlyTopUpDollars(Number(e.target.value))}
                  />
                  <p className="text-muted-foreground text-sm">
                    Amount to top up to each month if balance falls below
                  </p>
                </div>

                <div className="flex items-center space-x-2">
                  <Checkbox
                    id="addInitialGrant"
                    checked={addInitialGrant}
                    onCheckedChange={checked => setAddInitialGrant(checked === true)}
                  />
                  <Label htmlFor="addInitialGrant" className="cursor-pointer">
                    Add initial grant in this amount
                  </Label>
                </div>
              </>
            )}

            <div className="rounded-lg border border-blue-500/20 bg-blue-500/10 p-3 text-sm">
              <p className="mb-2 font-medium">This will:</p>
              <ul className="text-muted-foreground list-disc space-y-1 pl-5">
                <li>Set the organization plan to Enterprise</li>
                <li>Disable seat requirements</li>
                <li>Suppress trial messaging</li>
                {effectiveAddInitialGrant && (
                  <li>Grant ${effectiveMonthlyTopUpDollars} in initial credits</li>
                )}
                {allowsCredits ? (
                  <li>Set ${effectiveMonthlyTopUpDollars}/month as the top-up amount</li>
                ) : (
                  <li className="text-yellow-400">No credits will be granted (Seed tier)</li>
                )}
                <li className="font-medium text-green-400">No email will be sent</li>
              </ul>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleConfirmAdd} disabled={addToOssMutation.isPending}>
              {addToOssMutation.isPending ? 'Adding...' : 'Add to OSS Program'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

type BooleanFilterKey =
  | 'hasKiloAccount'
  | 'hasGitHubIntegration'
  | 'hasCodeReviewsEnabled'
  | 'isOnboardingComplete';

type Filters = {
  search: string;
  tier: 'all' | OssTier;
} & { [K in BooleanFilterKey]: 'all' | NonNullable<OssSponsorshipListFilters[K]> };

const PAGE_SIZE = 50;

export function SponsorshipsTable({
  viewerActive,
  viewerKey,
  viewerEpoch,
  isViewerCurrent,
}: SearchSectionProps) {
  const trpc = useTRPC();

  const [sortField, setSortField] = useState<OssSponsorshipSortField>('createdAt');
  const [sortDirection, setSortDirection] = useState<OssSponsorshipSortDirection>('desc');
  const [filters, setFilters] = useState<Filters>({
    search: '',
    hasKiloAccount: 'all',
    hasGitHubIntegration: 'all',
    hasCodeReviewsEnabled: 'all',
    isOnboardingComplete: 'all',
    tier: 'all',
  });
  const [isExporting, setIsExporting] = useState(false);
  const debouncedSearchQuery = useDebouncedValue(filters.search.trim(), 300);
  const filterKey = [
    debouncedSearchQuery,
    filters.hasKiloAccount,
    filters.hasGitHubIntegration,
    filters.hasCodeReviewsEnabled,
    filters.isOnboardingComplete,
    filters.tier,
    sortField,
    sortDirection,
  ].join('\0');
  const [pageState, setPageState] = useState({ filterKey, page: 0 });
  if (pageState.filterKey !== filterKey) {
    setPageState({ filterKey, page: 0 });
  }
  const page = pageState.filterKey === filterKey ? pageState.page : 0;
  const setPage = useCallback(
    (nextPage: number) => setPageState({ filterKey, page: nextPage }),
    [filterKey]
  );

  const listFilters: OssSponsorshipListFilters = {
    search: debouncedSearchQuery || undefined,
    tier: filters.tier === 'all' ? undefined : filters.tier,
    hasKiloAccount: filters.hasKiloAccount === 'all' ? undefined : filters.hasKiloAccount,
    hasGitHubIntegration:
      filters.hasGitHubIntegration === 'all' ? undefined : filters.hasGitHubIntegration,
    hasCodeReviewsEnabled:
      filters.hasCodeReviewsEnabled === 'all' ? undefined : filters.hasCodeReviewsEnabled,
    isOnboardingComplete:
      filters.isOnboardingComplete === 'all' ? undefined : filters.isOnboardingComplete,
    sortField,
    sortDirection,
  };

  const { data, isLoading, error } = useQuery(
    trpc.admin.ossSponsorship.listOssSponsorships.queryOptions(
      {
        ...listFilters,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      },
      { enabled: viewerActive }
    )
  );

  const sponsorships = useMemo(() => data?.items ?? [], [data]);
  const total = data?.total ?? 0;

  const handleSort = (field: OssSponsorshipSortField) => {
    if (sortField === field) {
      setSortDirection(prev => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  const getSortIcon = (field: OssSponsorshipSortField) => {
    if (sortField !== field) {
      return <ArrowUpDown className="ml-1 h-4 w-4 opacity-50" />;
    }
    return sortDirection === 'asc' ? (
      <ArrowUp className="ml-1 h-4 w-4" />
    ) : (
      <ArrowDown className="ml-1 h-4 w-4" />
    );
  };

  const handleExportCsv = async () => {
    if (!isViewerCurrent(viewerKey, viewerEpoch)) return;
    setIsExporting(true);
    try {
      const params = serializeOssSponsorshipListFilters(listFilters);
      const response = await adminFetch(`/admin/api/oss-sponsorships/export?${params.toString()}`);
      if (!isViewerCurrent(viewerKey, viewerEpoch)) return;
      if (!response.ok) {
        let message = `Failed to export CSV (${response.status})`;
        try {
          const body: unknown = await response.json();
          if (
            body &&
            typeof body === 'object' &&
            'error' in body &&
            typeof body.error === 'string'
          ) {
            message = body.error;
          }
        } catch {
          // Keep the status-based message when the error body is not JSON.
        }
        throw new Error(message);
      }
      const csv = await response.text();
      if (!isViewerCurrent(viewerKey, viewerEpoch)) return;
      downloadCsv(csv, `oss-sponsorships-${new Date().toISOString().split('T')[0]}.csv`);
      const rowCount = Math.max(0, parseCsvRecords(csv).length - 1);
      toast.success(`Exported ${rowCount} sponsorships`);
    } catch (exportError) {
      if (!isViewerCurrent(viewerKey, viewerEpoch)) return;
      toast.error(exportError instanceof Error ? exportError.message : 'Failed to export CSV');
    } finally {
      if (isViewerCurrent(viewerKey, viewerEpoch)) setIsExporting(false);
    }
  };

  const hasActiveFilters =
    filters.search.trim() !== '' ||
    filters.hasKiloAccount !== 'all' ||
    filters.hasGitHubIntegration !== 'all' ||
    filters.hasCodeReviewsEnabled !== 'all' ||
    filters.isOnboardingComplete !== 'all' ||
    filters.tier !== 'all';

  const clearFilters = () => {
    setFilters({
      search: '',
      hasKiloAccount: 'all',
      hasGitHubIntegration: 'all',
      hasCodeReviewsEnabled: 'all',
      isOnboardingComplete: 'all',
      tier: 'all',
    });
  };

  if (error) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Error</CardTitle>
          <CardDescription>Failed to load sponsorships</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground text-sm">
            {error instanceof Error ? error.message : 'An error occurred'}
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle>OSS Sponsorships</CardTitle>
            <CardDescription>
              {hasActiveFilters ? `${total} matching` : `${total} total`}
            </CardDescription>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={handleExportCsv}
            disabled={isLoading || isExporting || total === 0}
          >
            <Download className="mr-2 h-4 w-4" />
            Export CSV
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Filters */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-[200px] flex-1">
            <Input
              type="text"
              placeholder="Search by name, email, or ID..."
              value={filters.search}
              onChange={e => setFilters(prev => ({ ...prev, search: e.target.value }))}
            />
          </div>
          <select
            value={filters.hasKiloAccount}
            onChange={e =>
              setFilters(prev => ({
                ...prev,
                hasKiloAccount: e.target.value as Filters['hasKiloAccount'],
              }))
            }
            className="bg-background border-input rounded-md border px-3 py-2 text-sm"
          >
            <option value="all">Kilo Account: All</option>
            <option value="yes">Has Kilo Account</option>
            <option value="no">No Kilo Account</option>
          </select>
          <select
            value={filters.hasGitHubIntegration}
            onChange={e =>
              setFilters(prev => ({
                ...prev,
                hasGitHubIntegration: e.target.value as Filters['hasGitHubIntegration'],
              }))
            }
            className="bg-background border-input rounded-md border px-3 py-2 text-sm"
          >
            <option value="all">GitHub: All</option>
            <option value="yes">GitHub Connected</option>
            <option value="no">No GitHub</option>
          </select>
          <select
            value={filters.hasCodeReviewsEnabled}
            onChange={e =>
              setFilters(prev => ({
                ...prev,
                hasCodeReviewsEnabled: e.target.value as Filters['hasCodeReviewsEnabled'],
              }))
            }
            className="bg-background border-input rounded-md border px-3 py-2 text-sm"
          >
            <option value="all">Code Reviews: All</option>
            <option value="yes">Code Reviews Enabled</option>
            <option value="no">No Code Reviews</option>
          </select>
          <select
            value={filters.isOnboardingComplete}
            onChange={e =>
              setFilters(prev => ({
                ...prev,
                isOnboardingComplete: e.target.value as Filters['isOnboardingComplete'],
              }))
            }
            className="bg-background border-input rounded-md border px-3 py-2 text-sm"
          >
            <option value="all">Onboarding: All</option>
            <option value="yes">Onboarding Complete</option>
            <option value="no">Not Complete</option>
          </select>
          <select
            value={filters.tier}
            onChange={e =>
              setFilters(prev => ({
                ...prev,
                tier: e.target.value === 'all' ? 'all' : (Number(e.target.value) as OssTier),
              }))
            }
            className="bg-background border-input rounded-md border px-3 py-2 text-sm"
          >
            <option value="all">Tier: All</option>
            {OSS_TIERS.map(value => (
              <option key={value} value={value}>
                {OSS_TIER_CONFIG[value].name}
              </option>
            ))}
          </select>
          {hasActiveFilters && (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              <X className="mr-1 h-4 w-4" />
              Clear
            </Button>
          )}
        </div>

        {isLoading ? (
          <div className="text-muted-foreground py-8 text-center">Loading sponsorships...</div>
        ) : total === 0 ? (
          <div className="text-muted-foreground py-8 text-center">
            {hasActiveFilters ? 'No sponsorships match your filters' : 'No OSS sponsorships found'}
          </div>
        ) : sponsorships.length === 0 ? (
          <div className="text-muted-foreground py-8 text-center">No sponsorships on this page</div>
        ) : (
          <div className="overflow-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('organizationName')}
                  >
                    <div className="flex items-center">
                      Organization Name
                      {getSortIcon('organizationName')}
                    </div>
                  </TableHead>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('email')}
                  >
                    <div className="flex items-center">
                      Owner Email
                      {getSortIcon('email')}
                    </div>
                  </TableHead>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('hasKiloAccount')}
                  >
                    <div className="flex items-center">
                      Kilo Account
                      {getSortIcon('hasKiloAccount')}
                    </div>
                  </TableHead>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('hasGitHubIntegration')}
                  >
                    <div className="flex items-center">
                      GitHub
                      {getSortIcon('hasGitHubIntegration')}
                    </div>
                  </TableHead>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('hasCodeReviewsEnabled')}
                  >
                    <div className="flex items-center">
                      Code Reviews
                      {getSortIcon('hasCodeReviewsEnabled')}
                    </div>
                  </TableHead>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('isOnboardingComplete')}
                  >
                    <div className="flex items-center">
                      Onboarding
                      {getSortIcon('isOnboardingComplete')}
                    </div>
                  </TableHead>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('hasCompletedCodeReview')}
                  >
                    <div className="flex items-center">
                      Completed Review
                      {getSortIcon('hasCompletedCodeReview')}
                    </div>
                  </TableHead>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('hasKiloClawInstance')}
                  >
                    <div className="flex items-center">
                      KiloClaw
                      {getSortIcon('hasKiloClawInstance')}
                    </div>
                  </TableHead>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('lastCodeReviewDate')}
                  >
                    <div className="flex items-center">
                      Last Review Date
                      {getSortIcon('lastCodeReviewDate')}
                    </div>
                  </TableHead>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('tier')}
                  >
                    <div className="flex items-center">
                      Tier
                      {getSortIcon('tier')}
                    </div>
                  </TableHead>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('monthlyCreditsUsd')}
                  >
                    <div className="flex items-center">
                      Monthly Credits
                      {getSortIcon('monthlyCreditsUsd')}
                    </div>
                  </TableHead>
                  <TableHead
                    className="hover:bg-muted/50 cursor-pointer select-none"
                    onClick={() => handleSort('createdAt')}
                  >
                    <div className="flex items-center">
                      Created At
                      {getSortIcon('createdAt')}
                    </div>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sponsorships.map(sponsorship => (
                  <TableRow key={sponsorship.organizationId}>
                    <TableCell>
                      <div className="space-y-1">
                        <Link
                          href={`/admin/organizations/${sponsorship.organizationId}`}
                          className="font-medium text-blue-400 hover:underline"
                        >
                          {sponsorship.organizationName}
                        </Link>
                        <p className="text-muted-foreground font-mono text-xs">
                          {sponsorship.organizationId.slice(0, 8)}...
                        </p>
                      </div>
                    </TableCell>
                    <TableCell className="font-mono text-sm">
                      {sponsorship.email ? (
                        sponsorship.kiloUserId ? (
                          <Link
                            href={`/admin/users/${encodeURIComponent(sponsorship.kiloUserId)}`}
                            className="text-blue-400 hover:underline"
                          >
                            {sponsorship.email}
                          </Link>
                        ) : (
                          sponsorship.email
                        )
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {sponsorship.hasKiloAccount ? (
                        <CheckCircle2 className="h-5 w-5 text-green-500" />
                      ) : (
                        <XCircle className="h-5 w-5 text-red-500" />
                      )}
                    </TableCell>
                    <TableCell>
                      {sponsorship.hasGitHubIntegration ? (
                        <CheckCircle2 className="h-5 w-5 text-green-500" />
                      ) : (
                        <XCircle className="h-5 w-5 text-red-500" />
                      )}
                    </TableCell>
                    <TableCell>
                      {sponsorship.hasCodeReviewsEnabled ? (
                        <CheckCircle2 className="h-5 w-5 text-green-500" />
                      ) : (
                        <XCircle className="h-5 w-5 text-red-500" />
                      )}
                    </TableCell>
                    <TableCell>
                      {sponsorship.isOnboardingComplete ? (
                        <CheckCircle2 className="h-5 w-5 text-green-500" />
                      ) : (
                        <XCircle className="h-5 w-5 text-red-500" />
                      )}
                    </TableCell>
                    <TableCell>
                      {sponsorship.hasCompletedCodeReview ? (
                        <CheckCircle2 className="h-5 w-5 text-green-500" />
                      ) : (
                        <XCircle className="h-5 w-5 text-red-500" />
                      )}
                    </TableCell>
                    <TableCell>
                      {sponsorship.hasKiloClawInstance ? (
                        <CheckCircle2 className="h-5 w-5 text-green-500" />
                      ) : (
                        <XCircle className="h-5 w-5 text-red-500" />
                      )}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-sm">
                      {sponsorship.lastCodeReviewDate
                        ? new Date(sponsorship.lastCodeReviewDate).toLocaleDateString()
                        : '—'}
                    </TableCell>
                    <TableCell>
                      <Badge variant="secondary">{getTierName(sponsorship.tier)}</Badge>
                    </TableCell>
                    <TableCell>
                      {sponsorship.monthlyCreditsUsd !== null &&
                      sponsorship.monthlyCreditsUsd > 0 ? (
                        <span className="font-mono">
                          ${sponsorship.monthlyCreditsUsd.toFixed(0)}/mo
                        </span>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-sm">
                      {new Date(sponsorship.createdAt).toLocaleDateString()}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {total > 0 && (
          <div className="flex items-center justify-between gap-3">
            <p className="text-muted-foreground text-sm">
              Showing {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, total)} of {total}
            </p>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={page === 0}
                onClick={() => setPage(Math.max(0, page - 1))}
              >
                Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={(page + 1) * PAGE_SIZE >= total}
                onClick={() => setPage(page + 1)}
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ManualEntrySection({ viewerKey, viewerEpoch, isViewerCurrent }: ViewerProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [githubUrl, setGithubUrl] = useState('');
  const [email, setEmail] = useState('');
  const [creditsDollars, setCreditsDollars] = useState<number>(0);
  const [tier, setTier] = useState<OssTier>(1);

  const repoName = useMemo(() => extractRepoName(githubUrl), [githubUrl]);
  const isGithubUrlValid = githubUrl === '' || repoName !== null;
  const isEmailValid = email === '' || email.includes('@');
  const allowsCredits = ossTierAllowsCredits(tier);
  const isCreditsValid = !allowsCredits || creditsDollars >= 0;
  const effectiveCreditsDollars = normalizeOssCreditsForTier(tier, creditsDollars);
  const canSubmit = githubUrl !== '' && repoName !== null && email.includes('@') && isCreditsValid;

  const processOssCsvMutation = useMutation(
    trpc.admin.ossSponsorship.processOssCsv.mutationOptions({
      onSuccess: results => {
        if (!isViewerCurrent(viewerKey, viewerEpoch)) return;
        const result = results[0];
        if (result?.success) {
          toast.success(`Successfully created sponsorship for ${repoName}`);
          setGithubUrl('');
          setEmail('');
          setCreditsDollars(0);
          setTier(1);
          void queryClient.invalidateQueries({
            queryKey: trpc.admin.ossSponsorship.listOssSponsorships.queryKey(),
          });
        } else {
          toast.error(result?.error ?? 'Failed to create sponsorship');
        }
      },
      onError: error => {
        if (!isViewerCurrent(viewerKey, viewerEpoch)) return;
        toast.error(error.message || 'Failed to create sponsorship');
      },
    })
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    const normalizedGithubUrl = normalizeGithubUrl(githubUrl);
    if (!normalizedGithubUrl) return;
    processOssCsvMutation.mutate([
      {
        githubUrl: normalizedGithubUrl,
        email,
        creditsDollars: effectiveCreditsDollars,
        tier,
      },
    ]);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Plus className="h-5 w-5" />
          Manual Entry
        </CardTitle>
        <CardDescription>Add a single OSS sponsorship manually</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="manual-github-url">GitHub URL</Label>
              <Input
                id="manual-github-url"
                type="text"
                placeholder="https://github.com/owner/repo"
                value={githubUrl}
                onChange={e => setGithubUrl(e.target.value)}
              />
              {githubUrl && !isGithubUrlValid && (
                <p className="text-destructive text-sm">Invalid GitHub repository URL</p>
              )}
              {repoName && (
                <p className="text-muted-foreground text-sm">
                  Organization name: <span className="font-medium">{repoName}</span>
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="manual-email">Email</Label>
              <Input
                id="manual-email"
                type="text"
                placeholder="user@example.com"
                value={email}
                onChange={e => setEmail(e.target.value)}
              />
              {email && !isEmailValid && (
                <p className="text-destructive text-sm">Invalid email address</p>
              )}
            </div>
            {allowsCredits && (
              <div className="space-y-2">
                <Label htmlFor="manual-credits">Credits (USD)</Label>
                <Input
                  id="manual-credits"
                  type="number"
                  min={0}
                  step={1}
                  value={creditsDollars}
                  onChange={e => setCreditsDollars(Number(e.target.value))}
                />
                {!isCreditsValid && (
                  <p className="text-destructive text-sm">Credits must be non-negative</p>
                )}
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor="manual-tier">Tier</Label>
              <select
                id="manual-tier"
                value={tier}
                onChange={e => setTier(Number(e.target.value) as OssTier)}
                className="bg-background border-input w-full rounded-md border px-3 py-2"
              >
                {OSS_TIERS.map(value => (
                  <option key={value} value={value}>
                    Tier {value} — {OSS_TIER_CONFIG[value].name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <Button type="submit" disabled={!canSubmit || processOssCsvMutation.isPending}>
            {processOssCsvMutation.isPending ? 'Creating...' : 'Create Sponsorship'}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

export default function OssSponsorshipPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const viewer = useBrowserViewer();
  const viewerKey = viewer.kiloUserId ?? viewer.id;
  const [peerSignedOut, setPeerSignedOut] = useState(false);
  const [renderedViewerKey, setRenderedViewerKey] = useState(viewerKey);
  const peerSignedOutRef = useRef(false);
  const viewerEpochRef = useRef(0);
  const previousViewerKeyRef = useRef(viewerKey);
  if (previousViewerKeyRef.current !== viewerKey) {
    previousViewerKeyRef.current = viewerKey;
    viewerEpochRef.current += 1;
  }
  const viewerEpoch = viewerEpochRef.current;
  const viewerActive =
    !peerSignedOut &&
    viewerKey !== undefined &&
    viewer.status !== 'unauthenticated' &&
    viewer.status !== 'loading' &&
    viewer.isAdmin !== false;
  // Wait for the previous viewer's cached queries to be cleared before mounting the sections.
  const viewerReady = viewerActive && renderedViewerKey === viewerKey;
  const currentViewerRef = useRef({ viewerKey, viewerActive, epoch: viewerEpoch });
  currentViewerRef.current = { viewerKey, viewerActive, epoch: viewerEpoch };
  const trpcRef = useRef(trpc);
  trpcRef.current = trpc;

  const clearQueries = useCallback(() => {
    const admin = trpcRef.current.admin.ossSponsorship;
    for (const queryKey of [
      admin.listOssSponsorships.queryKey(),
      admin.searchOrganizations.queryKey(),
    ]) {
      void queryClient.cancelQueries({ queryKey });
      queryClient.removeQueries({ queryKey });
    }
  }, [queryClient]);

  const isViewerCurrent = useCallback(
    (expectedViewerKey: string | undefined, expectedEpoch: number) =>
      !peerSignedOutRef.current &&
      currentViewerRef.current.viewerActive &&
      currentViewerRef.current.viewerKey === expectedViewerKey &&
      currentViewerRef.current.epoch === expectedEpoch,
    []
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && window.localStorage && event.storageArea !== window.localStorage) {
        return;
      }
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      peerSignedOutRef.current = true;
      viewerEpochRef.current += 1;
      currentViewerRef.current = {
        ...currentViewerRef.current,
        viewerActive: false,
        epoch: viewerEpochRef.current,
      };
      setPeerSignedOut(true);
      clearQueries();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [clearQueries]);

  const effectViewerKeyRef = useRef(viewerKey);
  useEffect(() => {
    const viewerChanged = effectViewerKeyRef.current !== viewerKey;
    effectViewerKeyRef.current = viewerKey;
    if (viewerChanged) {
      if (viewerKey !== undefined) {
        peerSignedOutRef.current = false;
        setPeerSignedOut(false);
      }
      clearQueries();
    }
    if (!viewerActive) clearQueries();
    setRenderedViewerKey(current => (current === viewerKey ? current : viewerKey));
  }, [viewerKey, viewerActive, clearQueries]);

  const sessionEnded = peerSignedOut || viewer.status === 'unauthenticated';
  const accessRequired = !sessionEnded && viewerKey !== undefined && viewer.isAdmin === false;
  const statusTitle = sessionEnded
    ? 'Session ended'
    : accessRequired
      ? 'Admin access required'
      : 'Checking session';
  const statusDescription = sessionEnded
    ? 'Your session was signed out. Sign in again to manage OSS sponsorships.'
    : accessRequired
      ? 'You need an active admin viewer to manage OSS sponsorships.'
      : 'Wait while your session is verified.';

  return (
    <div className="container mx-auto max-w-6xl space-y-8 p-8">
      <div>
        <h1 className="text-2xl font-bold">OSS Sponsorship Management</h1>
        <p className="text-muted-foreground">Import and manage OSS sponsorships</p>
      </div>

      {!viewerReady ? (
        <Card>
          <CardHeader>
            <CardTitle>{statusTitle}</CardTitle>
            <CardDescription>{statusDescription}</CardDescription>
          </CardHeader>
        </Card>
      ) : (
        <div className="space-y-8" key={`${viewerKey}:${viewerEpoch}`}>
          <CsvUploadSection
            viewerKey={viewerKey}
            viewerEpoch={viewerEpoch}
            isViewerCurrent={isViewerCurrent}
          />
          <ManualEntrySection
            viewerKey={viewerKey}
            viewerEpoch={viewerEpoch}
            isViewerCurrent={isViewerCurrent}
          />
          <AddExistingOrgSection
            viewerActive={viewerReady}
            viewerKey={viewerKey}
            viewerEpoch={viewerEpoch}
            isViewerCurrent={isViewerCurrent}
          />
          <SponsorshipsTable
            viewerActive={viewerReady}
            viewerKey={viewerKey}
            viewerEpoch={viewerEpoch}
            isViewerCurrent={isViewerCurrent}
          />
        </div>
      )}
    </div>
  );
}
