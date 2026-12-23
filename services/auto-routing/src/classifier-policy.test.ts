import type { ClassifierPolicy, NormalizedClassifierInput } from '@kilocode/auto-routing-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifierErrorStatus } from './classifier-analytics';
import { classifyUnderPolicy } from './classifier-policy';
import { ClassifierRunError } from './model-classifier';
import type * as ModelClassifierModule from './model-classifier';

const classifyNormalizedInput = vi.hoisted(() => vi.fn());
vi.mock('./model-classifier', async importOriginal => ({
  ...(await importOriginal<typeof ModelClassifierModule>()),
  classifyNormalizedInput,
}));

const env = {} as Parameters<typeof classifyUnderPolicy>[0];
const input = {} as NormalizedClassifierInput;
const ctx = { waitUntil: () => {} };

beforeEach(() => {
  classifyNormalizedInput
    .mockReset()
    .mockImplementation(async (_env, _input, classifierModel: string) => ({ classifierModel }));
});

describe('classifyUnderPolicy', () => {
  it('sends the concrete model the policy admitted and reports the configured alias', async () => {
    const result = await classifyUnderPolicy(
      env,
      input,
      '~lab/latest',
      ctx,
      {
        classifierProvider: { data_collection: 'deny' },
        allowedClassifiers: { '~lab/latest': { model: 'lab/v1', only: ['host'] } },
      },
      4_000
    );
    expect(classifyNormalizedInput).toHaveBeenCalledWith(
      env,
      input,
      'lab/v1',
      ctx,
      { data_collection: 'deny', only: ['host'] },
      4_000
    );
    expect(result.classifierModel).toBe('~lab/latest');
  });

  it('reports the configured alias when the concrete model fails', async () => {
    classifyNormalizedInput.mockRejectedValue(
      new ClassifierRunError('failed', {
        cost: 0.1,
        classifierModel: 'lab/v1',
        failureStage: 'invalid_response',
      })
    );
    await expect(
      classifyUnderPolicy(env, input, '~lab/latest', ctx, {
        allowedClassifiers: { '~lab/latest': { model: 'lab/v1' } },
      })
    ).rejects.toMatchObject({
      classifierModel: '~lab/latest',
      cost: 0.1,
      failureStage: 'invalid_response',
    });
  });

  it.each<[string, ClassifierPolicy]>([
    ['lab/v1', { allowedClassifiers: {} }],
    ['toString', { allowedClassifiers: {} }],
  ])('never sends the prompt to %s under %j', async (model, policy) => {
    const error: unknown = await classifyUnderPolicy(env, input, model, ctx, policy).catch(e => e);
    expect(classifierErrorStatus(error)).toBe('policy_denied');
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });
});
