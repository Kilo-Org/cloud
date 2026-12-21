/**
 * Negative type cases for `submitManualAnalysisStart` parameters. The verdict
 * comes from `pnpm typecheck`: each invalid call below MUST fail to compile,
 * and its `@ts-expect-error` directive turns that failure into the check. Only
 * type imports are used so running this file under Jest loads no runtime
 * modules.
 */
import { describe, expect, it } from '@jest/globals';

import type { submitManualAnalysisStart } from './manual-analysis-client';

type StartParams = Parameters<typeof submitManualAnalysisStart>[0];

function assertExclusiveOwner(params: StartParams) {
  const base = {
    findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    actorUserId: 'user-1',
  };

  const organizationCall: StartParams = {
    ...base,
    owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  };
  const userCall: StartParams = { ...base, owner: { userId: 'user-1' } };

  const bothOwners: StartParams = {
    ...base,
    // @ts-expect-error both identifiers are rejected at compile time
    owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', userId: 'user-1' },
  };
  const noOwner: StartParams = {
    ...base,
    // @ts-expect-error neither identifier is rejected at compile time
    owner: {},
  };

  void organizationCall;
  void userCall;
  void bothOwners;
  void noOwner;
  void params;
}

describe('manual analysis start params type contract', () => {
  it('is enforced by typecheck', () => {
    expect(typeof assertExclusiveOwner).toBe('function');
  });
});
