import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  organizations,
  organization_memberships,
  organization_sso_domains,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import {
  DEV_ORG_ID,
  DEV_ORG_NAME,
  hosted_domain_specials,
} from '@kilocode/web-shared/lib/auth/constants';
import { defaultOrganizationSettings } from '@kilocode/web-shared/lib/organizations/organizations';
import { authorizeDevFixture } from '../auth';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await authorizeDevFixture(request);
  if (user instanceof NextResponse) return user;

  try {
    await db.transaction(async tx => {
      await tx
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, DEV_ORG_ID));
      await tx.delete(organizations).where(eq(organizations.id, DEV_ORG_ID));
      await tx.insert(organizations).values({
        id: DEV_ORG_ID,
        name: DEV_ORG_NAME,
        require_seats: false,
        created_by_kilo_user_id: user.id,
        free_trial_end_at: '9999-12-31T23:59:59.000Z',
        plan: 'enterprise',
        settings: defaultOrganizationSettings(),
      });
      await tx.insert(organization_sso_domains).values({
        organization_id: DEV_ORG_ID,
        domain: hosted_domain_specials.kilocode_admin,
        created_by_kilo_user_id: user.id,
      });
      await tx.insert(organization_memberships).values({
        organization_id: DEV_ORG_ID,
        kilo_user_id: user.id,
        role: 'owner',
      });
    });

    return NextResponse.json({
      success: true,
      organizationId: DEV_ORG_ID,
      organizationName: DEV_ORG_NAME,
    });
  } catch (error) {
    console.error('Error creating development organization:', error);
    return NextResponse.json(
      { error: 'Failed to create Kilocode dev organization' },
      { status: 500 }
    );
  }
}
