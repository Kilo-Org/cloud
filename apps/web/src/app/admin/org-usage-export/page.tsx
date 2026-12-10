'use client';

import { useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { Download } from 'lucide-react';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import AdminPage from '@/app/admin/components/AdminPage';
import { BreadcrumbItem } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useStepUpActive } from '@/components/admin/step-up/StepUpProvider';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_MONTHS = 24;

function monthValue(year: number, monthIndex: number): string {
  const date = new Date(Date.UTC(year, monthIndex, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** The last three complete UTC months. */
function defaultRange(): { from: string; to: string } {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return { from: monthValue(year, month - 3), to: monthValue(year, month - 1) };
}

function monthCount(from: string, to: string): number {
  const [fromYear, fromMonth] = from.split('-').map(Number);
  const [toYear, toMonth] = to.split('-').map(Number);
  return (toYear - fromYear) * 12 + (toMonth - fromMonth) + 1;
}

function validate(organizationId: string, from: string, to: string): string | null {
  if (!UUID_PATTERN.test(organizationId)) return 'Organization ID must be a UUID.';
  if (!MONTH_PATTERN.test(from) || !MONTH_PATTERN.test(to)) {
    return 'Choose a from month and a to month.';
  }
  const months = monthCount(from, to);
  if (months < 1) return 'The to month must not precede the from month.';
  if (months > MAX_MONTHS) return `Export at most ${MAX_MONTHS} months at a time.`;
  return null;
}

function OrgUsageExportForm() {
  const fieldId = useId();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const stepUpActive = useStepUpActive();
  const searchParams = useSearchParams();
  const [organizationId, setOrganizationId] = useState(searchParams.get('organizationId') ?? '');
  const [{ from, to }, setRange] = useState(defaultRange);
  const [isPreparing, setIsPreparing] = useState(false);

  const error = validate(organizationId.trim(), from, to);
  const showError = error !== null && organizationId.trim() !== '';

  async function handleDownload() {
    if (error) return;
    if (stepUpActive) {
      setIsPreparing(true);
      try {
        await queryClient.fetchQuery(
          trpc.admin.orgUsageExport.checkAccess.queryOptions(undefined, { staleTime: 0 })
        );
      } catch {
        toast.error('Could not verify access before download. Try again.');
        return;
      } finally {
        setIsPreparing(false);
      }
    }
    const params = new URLSearchParams({ organizationId: organizationId.trim(), from, to });
    // Navigate directly so the browser handles the download.
    window.location.href = `/admin/api/org-usage-export?${params}`;
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Export organization usage</CardTitle>
        <CardDescription>
          For Sales: export spend per organization and model for an organization and all its
          sub-organizations, as a ZIP of CSV files. Spend is cost as shown on the usage dashboard,
          counting organization members only. Months are UTC; the coverage file shows how many hours
          of each month are built.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor={`${fieldId}-organization`}>Organization ID</Label>
          <Input
            id={`${fieldId}-organization`}
            placeholder="Enter the organization UUID"
            aria-invalid={showError && !UUID_PATTERN.test(organizationId.trim())}
            value={organizationId}
            onChange={event => setOrganizationId(event.target.value)}
          />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor={`${fieldId}-from`}>From month</Label>
            <Input
              id={`${fieldId}-from`}
              type="month"
              value={from}
              onChange={event => setRange(range => ({ ...range, from: event.target.value }))}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${fieldId}-to`}>To month</Label>
            <Input
              id={`${fieldId}-to`}
              type="month"
              value={to}
              onChange={event => setRange(range => ({ ...range, to: event.target.value }))}
            />
          </div>
        </div>
        {showError && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <Button onClick={() => void handleDownload()} disabled={error !== null || isPreparing}>
          <Download />
          {isPreparing ? 'Checking access...' : 'Download ZIP'}
        </Button>
      </CardContent>
    </Card>
  );
}

export default function OrgUsageExportPage() {
  const { canExportOrgUsage, isPermissionResolved, isError, refetch } = useAdminPermissions();

  const breadcrumbs = <BreadcrumbItem className="hidden md:block">Org Usage Export</BreadcrumbItem>;

  if (isError) {
    return (
      <AdminPage breadcrumbs={breadcrumbs}>
        <Card className="max-w-xl">
          <CardHeader>
            <CardTitle>Could not check organization usage export access</CardTitle>
            <CardDescription>The permission check request failed.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button
              variant="outline"
              onClick={() => {
                void refetch();
              }}
            >
              Retry
            </Button>
          </CardContent>
        </Card>
      </AdminPage>
    );
  }

  if (!isPermissionResolved) {
    return (
      <AdminPage breadcrumbs={breadcrumbs}>
        <Card className="max-w-xl">
          <CardContent className="text-muted-foreground py-8 text-center text-sm">
            Checking organization usage export access...
          </CardContent>
        </Card>
      </AdminPage>
    );
  }

  if (!canExportOrgUsage) {
    return (
      <AdminPage breadcrumbs={breadcrumbs}>
        <Card className="max-w-xl">
          <CardHeader>
            <CardTitle>Organization usage export access required</CardTitle>
            <CardDescription>
              Ask a superadmin to grant Organization usage export permission on the Admins page.
            </CardDescription>
          </CardHeader>
        </Card>
      </AdminPage>
    );
  }

  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="w-full max-w-3xl space-y-4">
        <OrgUsageExportForm />
      </div>
    </AdminPage>
  );
}
