import { getWorkerDb } from '@kilocode/db/client';
import { describe, expect, it } from 'vitest';
import { buildBitbucketCodeReviewGrantQuery } from './bitbucket-code-review-grant.js';

describe('buildBitbucketCodeReviewGrantQuery', () => {
  it('requires a non-deleted organization', () => {
    const db = getWorkerDb('postgres://unused:unused@localhost:0/unused');
    const query = buildBitbucketCodeReviewGrantQuery(db, {
      grantId: '123e4567-e89b-12d3-a456-426614174050',
      organizationId: '123e4567-e89b-12d3-a456-426614174051',
      kiloUserId: '123e4567-e89b-12d3-a456-426614174052',
      integrationId: '123e4567-e89b-12d3-a456-426614174053',
      workspaceUuid: '123e4567-e89b-12d3-a456-426614174054',
      workspaceSlug: 'acme',
    }).toSQL();

    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.sql).toContain('"organization_memberships"');
  });
});
