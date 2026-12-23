import { describe, expect, it } from '@jest/globals';
import type { GatewayModelWithEndpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  directKeyTestTraits,
  gatewayKeyTestTraits,
  markKeyTestModels,
  type KeyTestTraits,
} from './key-test-model';

function gatewayModel(fields: Partial<GatewayModelWithEndpoints>): GatewayModelWithEndpoints {
  return { id: 'acme/model', name: 'Model', endpoints: [], ...fields };
}

function traitsOf(model: GatewayModelWithEndpoints, modelId = model.id) {
  return gatewayKeyTestTraits(model, {
    modelId,
    endpoints: model.endpoints,
    recommended: false,
  });
}

function defaultOf(models: Record<string, KeyTestTraits | undefined>) {
  const marked = markKeyTestModels(
    Object.entries(models).map(([id, test]) => ({ id, name: id, costTracking: true, test }))
  );
  const defaults = marked.filter(model => model.keyTest === 'default');
  expect(defaults.length).toBeLessThanOrEqual(1);
  return defaults[0]?.id;
}

const typical = { typical: true, recommended: false, price: 5 };

describe('gatewayKeyTestTraits', () => {
  it.each([
    ['image-only', { architecture: { output_modalities: ['image'] } }],
    ['audio', { architecture: { output_modalities: ['text', 'audio'] } }],
    ['video', { modalities: { input: ['text'], output: ['text', 'video'] } }],
    ['batch', { id: 'acme/model:batch', architecture: { output_modalities: ['text'] } }],
  ])('leaves out %s models', (_kind, fields) => {
    expect(traitsOf(gatewayModel(fields))).toBeUndefined();
  });

  it.each([
    ['models that also output images', { architecture: { output_modalities: ['image', 'text'] } }],
    ['deprecated models', { deprecated_at: 1 }],
  ])('offers %s, but not as a typical model', (_kind, fields) => {
    expect(traitsOf(gatewayModel(fields))).toMatchObject({ typical: false });
  });

  it('recognises a latest alias by the id it is listed under', () => {
    expect(traitsOf(gatewayModel({}), '~acme/model-latest')).toMatchObject({ typical: false });
    expect(traitsOf(gatewayModel({}))).toMatchObject({ typical: true });
  });

  it('takes the lowest positive price of the endpoints that serve the key', () => {
    const endpoint = (prompt: string, completion: string) => ({ pricing: { prompt, completion } });
    expect(
      traitsOf(
        gatewayModel({
          endpoints: [endpoint('0', '0'), endpoint('3', '4'), endpoint('1', '2'), {}],
        })
      )
    ).toEqual({ typical: true, recommended: false, price: 3 });
    expect(traitsOf(gatewayModel({ endpoints: [endpoint('-1', '-1')] }))?.price).toBeNull();
  });
});

describe('directKeyTestTraits', () => {
  it('treats free and unpriced models alike', () => {
    const model = { id: 'm', name: 'M', context_length: 1, max_completion_tokens: 1 };
    const free = [{ start_context_length: 0, input: 0, output: 0 }] as const;
    const paid = [{ start_context_length: 0, input: 1, output: 2 }] as const;
    expect(directKeyTestTraits(model, false).price).toBeNull();
    expect(directKeyTestTraits({ ...model, pricing: [...free] }, false).price).toBeNull();
    expect(directKeyTestTraits({ ...model, pricing: [...paid] }, false).price).toBe(3);
  });
});

describe('markKeyTestModels', () => {
  it('defaults to the cheapest model', () => {
    expect(defaultOf({ a: typical, b: { ...typical, price: 1 }, c: typical })).toBe('b');
  });

  it('prefers recommended models, then priced ones, then the first', () => {
    const recommended = { ...typical, recommended: true, price: 9 };
    expect(defaultOf({ a: { ...typical, price: 1 }, b: recommended })).toBe('b');
    expect(defaultOf({ a: { ...typical, price: null }, b: typical })).toBe('b');
    expect(defaultOf({ a: { ...typical, price: null }, b: { ...typical, price: null } })).toBe('a');
  });

  it('defaults to an atypical model only when there is no other', () => {
    const atypical = { typical: false, recommended: true, price: 1 };
    expect(defaultOf({ a: atypical, b: typical })).toBe('b');
    expect(defaultOf({ a: atypical, b: undefined })).toBe('a');
  });

  it('leaves models a test cannot call unmarked', () => {
    expect(
      markKeyTestModels([
        { id: 'a', name: 'A', costTracking: true, test: undefined },
        { id: 'b', name: 'B', costTracking: false, test: typical },
        { id: 'c', name: 'C', costTracking: false, test: typical },
      ])
    ).toEqual([
      { id: 'a', name: 'A', costTracking: true },
      { id: 'b', name: 'B', costTracking: false, keyTest: 'default' },
      { id: 'c', name: 'C', costTracking: false, keyTest: 'supported' },
    ]);
  });
});
