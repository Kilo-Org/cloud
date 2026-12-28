import { and, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';

import { isSafeOssGitHubUrl } from '@/lib/oss-sponsorship/constants';
import { createPublicReportLoader, type PublicReport } from '@/lib/public-report';
import { organizations } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-base-types';

export const ossSponsorsSchema = z.array(
  z.object({
    githubUrl: z.string().url().refine(isSafeOssGitHubUrl, {
      message: 'GitHub URL must be an https://github.com URL',
    }),
    tier: z.number(),
  })
);

export type OssSponsor = z.infer<typeof ossSponsorsSchema>[number];

async function loadOssSponsors(): Promise<OssSponsor[]> {
  const ossOrgs = await readDb
    .select({
      githubUrl: sql<
        OrganizationSettings['oss_github_url']
      >`${organizations.settings}->'oss_github_url'`.as('oss_github_url'),
      tier: sql<
        OrganizationSettings['oss_sponsorship_tier']
      >`${organizations.settings}->'oss_sponsorship_tier'`.as('oss_sponsorship_tier'),
    })
    .from(organizations)
    .where(
      and(
        sql`${organizations.settings}->>'oss_sponsorship_tier' IS NOT NULL`,
        sql`${organizations.settings}->>'oss_github_url' IS NOT NULL`,
        isNull(organizations.deleted_at)
      )
    );

  const sponsors: OssSponsor[] = [];
  for (const org of ossOrgs) {
    const { tier, githubUrl } = org;
    if (tier != null && githubUrl && isSafeOssGitHubUrl(githubUrl)) {
      sponsors.push({ githubUrl, tier });
    }
  }

  return sponsors;
}

export const ossSponsorsReport: PublicReport<OssSponsor[]> = {
  errorMessage: 'Failed to fetch OSS sponsors',
  loader: createPublicReportLoader({
    load: loadOssSponsors,
    schema: ossSponsorsSchema,
    source: 'public-oss-sponsors-api',
  }),
};
