import React from 'react';
import { OrganizationAdminDashboard } from '@/app/admin/components/OrganizationAdmin/OrganizationAdminDashboard';
import { requireAdminPage, AdminStepUpGate } from '@/lib/admin/require-admin-page';
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';

async function getOrganizationPlan(rawOrganizationId: string): Promise<string | undefined> {
  const parsedOrganizationId = canonicalOrganizationIdSchema.safeParse(rawOrganizationId);
  if (!parsedOrganizationId.success) {
    return undefined;
  }

  const [organization] = await db
    .select({ plan: organizations.plan })
    .from(organizations)
    .where(and(eq(organizations.id, parsedOrganizationId.data), isNull(organizations.deleted_at)))
    .limit(1);

  return organization?.plan;
}

export default async function OrganizationDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const adminAccess = await requireAdminPage();
  if (!adminAccess.user) {
    return <AdminStepUpGate requirement={adminAccess.stepUp} />;
  }

  const { id } = await params;
  const organizationId = decodeURIComponent(id);
  const initialPlan = await getOrganizationPlan(organizationId);
  // admins are always owners of every organization
  return <OrganizationAdminDashboard organizationId={organizationId} initialPlan={initialPlan} />;
}
