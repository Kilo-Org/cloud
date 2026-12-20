/**
 * Negative type cases for the `SecurityFindingListRow` projection. The verdict
 * comes from `pnpm typecheck`, whose tsconfig includes every TypeScript file in
 * this app: each invalid access below MUST fail to compile, and its
 * `@ts-expect-error` directive turns that failure into the check. Only type
 * imports are used so running this file under Jest loads no runtime modules.
 */
import { describe, expect, it } from '@jest/globals';

import type { listSecurityFindings, SecurityFindingListRow } from './security-findings';
import type { decorateFindingsWithRemediation } from './security-remediation';

type ListedFinding = Awaited<ReturnType<typeof listSecurityFindings>>['findings'][number];
type DecoratedFinding = Awaited<
  ReturnType<typeof decorateFindingsWithRemediation<SecurityFindingListRow>>
>[number];

function assertProjectionTypes(
  row: ListedFinding | undefined,
  decorated: DecoratedFinding | undefined
) {
  const updatedAt: string | undefined = row?.raw_data?.updated_at;
  const decoratedUpdatedAt: string | undefined = decorated?.raw_data?.updated_at;

  // @ts-expect-error list findings only project raw_data.updated_at
  const unprojectedListField = row?.raw_data?.number;
  // @ts-expect-error remediation decoration preserves the narrowed raw_data
  const unprojectedDecoratedField = decorated?.raw_data?.security_advisory;

  void updatedAt;
  void decoratedUpdatedAt;
  void unprojectedListField;
  void unprojectedDecoratedField;
}

describe('SecurityFindingListRow projection type contract', () => {
  it('is enforced by typecheck', () => {
    expect(typeof assertProjectionTypes).toBe('function');
  });
});
