import { describe, expect, it } from 'vitest';
import * as canonical from '../../../../packages/sandbox-sdk/src/environment-build-status.js';
import * as shared from './environment-build-status.js';
import { environmentBuildRequestResultSchema } from './environment-build-status.js';

const accepted = {
  status: 'accepted' as const,
  buildId: '00000000-0000-4000-8000-0000000000b1',
  created: true,
};

describe('environment build status contracts', () => {
  it('reuses the canonical sandbox-sdk schemas instead of copying them', () => {
    expect(shared.ENVIRONMENT_BUILD_PUBLIC_STATES).toBe(canonical.ENVIRONMENT_BUILD_PUBLIC_STATES);
    expect(shared.environmentBuildSummarySchema).toBe(canonical.environmentBuildSummarySchema);
    expect(shared.environmentSnapshotSummarySchema).toBe(
      canonical.environmentSnapshotSummarySchema
    );
    expect(shared.environmentBuildStatusSchema).toBe(canonical.environmentBuildStatusSchema);
    expect(shared.environmentBuildLogsSchema).toBe(canonical.environmentBuildLogsSchema);
    expect(shared.environmentBuildAcceptedSchema).toBe(canonical.environmentBuildAcceptedSchema);
    expect(shared.environmentBuildCancelResultSchema).toBe(
      canonical.environmentBuildCancelResultSchema
    );
  });

  it('rejects unexpected fields on the shared strict schemas', () => {
    expect(shared.environmentBuildAcceptedSchema.safeParse(accepted).success).toBe(true);
    expect(
      shared.environmentBuildAcceptedSchema.safeParse({ ...accepted, extra: true }).success
    ).toBe(false);
    expect(
      environmentBuildRequestResultSchema.safeParse({ ...accepted, extra: true }).success
    ).toBe(false);
    expect(
      shared.environmentBuildCancelResultSchema.safeParse({ status: 'canceled', extra: true })
        .success
    ).toBe(false);
  });
});
