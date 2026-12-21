import { describe, expect, it } from 'vitest';
import {
  ManualAnalysisStartCommandSchema,
  ManualAnalysisStartRequestSchema,
} from './security-auto-analysis';

const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const commandId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const request = {
  schemaVersion: 1 as const,
  findingId,
  owner: { organizationId },
  actorUserId: 'user-123',
};

describe('manual analysis start contract', () => {
  it('accepts a valid request without commandId', () => {
    expect(ManualAnalysisStartRequestSchema.safeParse(request).success).toBe(true);
  });

  it.each([
    ['neither owner field', {}],
    ['both owner fields', { organizationId, userId: 'user-123' }],
  ])('rejects an owner with %s', (_label, owner) => {
    expect(ManualAnalysisStartRequestSchema.safeParse({ ...request, owner }).success).toBe(false);
  });

  it('requires a UUID commandId only on the queued command', () => {
    expect(ManualAnalysisStartRequestSchema.safeParse(request).success).toBe(true);
    expect(ManualAnalysisStartCommandSchema.safeParse(request).success).toBe(false);
    expect(ManualAnalysisStartCommandSchema.safeParse({ ...request, commandId }).success).toBe(
      true
    );
  });

  it('preserves the wire payload for requested models and start flags', () => {
    const parsed = ManualAnalysisStartRequestSchema.parse({
      ...request,
      requestedModels: {
        model: 'model/a',
        triageModel: 'model/b',
        analysisModel: 'model/c',
      },
      forceSandbox: true,
      retrySandboxOnly: false,
      restartActive: true,
    });

    expect(parsed).toMatchObject({
      requestedModels: {
        model: 'model/a',
        triageModel: 'model/b',
        analysisModel: 'model/c',
      },
      forceSandbox: true,
      retrySandboxOnly: false,
      restartActive: true,
    });
  });
});
