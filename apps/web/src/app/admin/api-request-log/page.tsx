'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import AdminPage from '@/app/admin/components/AdminPage';
import { LogExportForm } from '@/app/admin/components/LogExportForm';
import { BreadcrumbItem } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useStepUpActive } from '@/components/admin/step-up/StepUpProvider';

export default function ApiRequestLogPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const stepUpActive = useStepUpActive();
  const { canExportApiRequestLogs, isPermissionResolved, isError, refetch } = useAdminPermissions();

  async function preflight() {
    if (!stepUpActive) return;
    await queryClient.fetchQuery(
      trpc.admin.apiRequestLog.checkAccess.queryOptions(undefined, { staleTime: 0 })
    );
  }

  const breadcrumbs = <BreadcrumbItem className="hidden md:block">API Request Log</BreadcrumbItem>;

  if (isError) {
    return (
      <AdminPage breadcrumbs={breadcrumbs}>
        <Card className="max-w-xl">
          <CardHeader>
            <CardTitle>Could not check API request log export access</CardTitle>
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
            Checking API request log export access...
          </CardContent>
        </Card>
      </AdminPage>
    );
  }

  if (!canExportApiRequestLogs) {
    return (
      <AdminPage breadcrumbs={breadcrumbs}>
        <Card className="max-w-xl">
          <CardHeader>
            <CardTitle>API request log export access required</CardTitle>
            <CardDescription>
              Ask a superadmin to grant API request log exporter permission on the Admins page.
            </CardDescription>
          </CardHeader>
        </Card>
      </AdminPage>
    );
  }

  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="w-full max-w-3xl space-y-4">
        <LogExportForm
          title="Download API Request Log"
          description="Requests and responses logged for the opt-ins below, kept for 30 days."
          downloadPath="/admin/api/api-request-log/download"
          idLabel="Usage IDs"
          idPlaceholder="Enter usage UUIDs"
          showGenerationId
          multipleIds
          preflight={preflight}
        />
      </div>
    </AdminPage>
  );
}
