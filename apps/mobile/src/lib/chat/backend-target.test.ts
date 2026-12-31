import { ModelError } from '@kilocode/harness-sdk';
import { onlineManager } from '@tanstack/react-query';
import { describe, expect, it, onTestFinished } from 'vitest';

import { i18n } from '@/i18n';

import { type BackendModel, type StoredChatBackend } from './backend-store';
import {
  backendFailureKey,
  backendTargetId,
  CREDITS_FAILURE_KEY,
  decodeBackendTarget,
  localTargetId,
  resolveChatTarget,
} from './backend-target';
import { localModelOptions, requiresBackendDisclosure } from './backend-model-options';

const first: StoredChatBackend = {
  id: 'server-one',
  revision: 1,
  name: 'One',
  baseUrl: 'https://one.example/v1',
  apiKind: 'chat_completions',
  apiKey: '',
  headers: {},
  models: [
    { id: 'vendor/model:latest', name: 'Model', tools: false, images: false, reasoning: false },
  ],
  allowLocalHttp: false,
};
const modelId = 'vendor/model:latest';

describe('backendFailureKey', () => {
  it('says a remote model needs a connection while the device is offline', () => {
    onlineManager.setOnline(false);
    onTestFinished(() => {
      onlineManager.setOnline(true);
    });

    expect(backendFailureKey(new Error('Network request failed'))).toBe('modelChat.offlineFailure');
  });

  it('keeps the generic copy for a failure while online', () => {
    expect(backendFailureKey(new Error('upstream 500'))).toBe('common.somethingWentWrong');
  });

  it('names the connection when the request or its stream breaks while the device reads online', () => {
    const dropped = new ModelError({
      reason: 'transport',
      cause: new TypeError('Network request failed'),
    });

    expect(backendFailureKey(dropped)).toBe('modelChat.connectionLost');
    expect(backendFailureKey(new ModelError({ reason: 'body', cause: '{' }))).toBe(
      'common.somethingWentWrong'
    );
  });

  it('says the account cannot pay when the gateway answers payment required', () => {
    const failure = new ModelError({
      reason: 'status',
      status: 402,
      cause: '{"error":{"message":"Add credits to continue"},"error_type":"usage_limit_exceeded"}',
    });

    expect(backendFailureKey(failure, 'kilo-auto/frontier')).toBe(CREDITS_FAILURE_KEY);
  });

  it('says the account cannot pay when the direct-provider path answers insufficient_credits', () => {
    const failure = new ModelError({
      reason: 'status',
      status: 402,
      cause: '{"error":{"message":"Insufficient credits"},"error_type":"insufficient_credits"}',
    });

    expect(backendFailureKey(failure, 'kilo-auto/frontier')).toBe(CREDITS_FAILURE_KEY);
  });

  it('keeps a payment refusal from a provider the person pays directly generic', () => {
    const failure = new ModelError({
      reason: 'status',
      status: 402,
      cause: 'Remote request rejected',
    });

    expect(backendFailureKey(failure, backendTargetId(first, modelId))).toBe(
      'common.somethingWentWrong'
    );
  });

  it('keeps a payment refusal relayed from the account own key generic', () => {
    /* Kilo relays a 402 from the account's provider key with the same status;
       the body names the key's failure rather than Kilo's credit block. */
    const failure = new ModelError({
      reason: 'status',
      status: 402,
      cause: '{"error":"provider says no","error_type":"byok_error","message":"provider says no"}',
    });

    expect(backendFailureKey(failure, 'kilo-auto/frontier')).toBe('common.somethingWentWrong');
  });

  it('keeps a 402 whose body names no error type generic', () => {
    const failure = new ModelError({ reason: 'status', status: 402, cause: 'not json' });

    expect(backendFailureKey(failure, 'kilo-auto/frontier')).toBe('common.somethingWentWrong');
  });

  it('keeps another gateway status generic', () => {
    const failure = new ModelError({ reason: 'status', status: 418, cause: 'teapot' });

    expect(backendFailureKey(failure, 'kilo-auto/frontier')).toBe('common.somethingWentWrong');
  });

  it('says the provider is limiting requests on 429', () => {
    const failure = new ModelError({ reason: 'status', status: 429, cause: 'slow down' });

    expect(backendFailureKey(failure, 'kilo-auto/frontier')).toBe('modelChat.providerRateLimited');
  });

  it('says the provider is limiting requests on 429 from a custom backend', () => {
    const failure = new ModelError({ reason: 'status', status: 429, cause: 'slow down' });

    expect(backendFailureKey(failure, backendTargetId(first, modelId))).toBe(
      'modelChat.providerRateLimited'
    );
  });

  it('says a custom backend refused its key on 401', () => {
    const failure = new ModelError({ reason: 'status', status: 401, cause: 'refused' });

    expect(backendFailureKey(failure, backendTargetId(first, modelId))).toBe(
      'modelChat.providerKeyRefused'
    );
  });

  it('says a custom backend refused its key on 403', () => {
    const failure = new ModelError({ reason: 'status', status: 403, cause: 'refused' });

    expect(backendFailureKey(failure, backendTargetId(first, modelId))).toBe(
      'modelChat.providerKeyRefused'
    );
  });

  it('says a custom backend no longer serves the model on 404', () => {
    const failure = new ModelError({ reason: 'status', status: 404, cause: 'not found' });

    expect(backendFailureKey(failure, backendTargetId(first, modelId))).toBe(
      'modelChat.providerModelMissing'
    );
  });

  it('says a custom backend no longer serves the model on 405', () => {
    const failure = new ModelError({ reason: 'status', status: 405, cause: 'method not allowed' });

    expect(backendFailureKey(failure, backendTargetId(first, modelId))).toBe(
      'modelChat.providerModelMissing'
    );
  });

  it('keeps a gateway 401 generic, because the account key is not the one at fault', () => {
    const failure = new ModelError({ reason: 'status', status: 401, cause: 'refused' });

    expect(backendFailureKey(failure, 'kilo-auto/frontier')).toBe('common.somethingWentWrong');
  });

  it('says the provider is unavailable on 502 from the gateway', () => {
    const failure = new ModelError({ reason: 'status', status: 502, cause: 'bad gateway' });

    expect(backendFailureKey(failure, 'kilo-auto/frontier')).toBe('modelChat.providerUnavailable');
  });

  it('says the provider is unavailable on 500 from a custom backend', () => {
    const failure = new ModelError({ reason: 'status', status: 500, cause: 'crashed' });

    expect(backendFailureKey(failure, backendTargetId(first, modelId))).toBe(
      'modelChat.providerUnavailable'
    );
  });

  it('says the provider is unavailable on a status failure received with no model', () => {
    const failure = new ModelError({ reason: 'status', status: 503, cause: 'down' });

    expect(backendFailureKey(failure)).toBe('modelChat.providerUnavailable');
  });

  it('maps a status failure carried as the cause of an outer failure the same way', () => {
    const status = new ModelError({ reason: 'status', status: 403, cause: 'refused' });
    const outer = new ModelError({ reason: 'transport', cause: status });

    expect(backendFailureKey(outer, backendTargetId(first, modelId))).toBe(
      'modelChat.providerKeyRefused'
    );
  });

  it('names the connection when a custom backend fails in transport, not a status', () => {
    const failure = new ModelError({ reason: 'transport', cause: 'socket closed' });

    expect(backendFailureKey(failure, backendTargetId(first, modelId))).toBe(
      'modelChat.connectionLost'
    );
  });
});

describe('persisted chat backend targets', () => {
  it('distinguishes the same upstream model on two configured backends', () => {
    const second = { ...first, id: 'server-two', baseUrl: 'https://two.example/v1' };
    const profiles = [first, second];
    const target = resolveChatTarget(backendTargetId(second, modelId), profiles);
    expect(target.kind).toBe('custom');
    if (target.kind !== 'custom') {
      throw new Error('Expected a custom target');
    }
    expect(target.backend.baseUrl).toBe('https://two.example/v1');
    expect(target.modelId).toBe(modelId);
  });

  it('refuses an edited endpoint instead of redirecting a stored conversation', () => {
    const target = backendTargetId(first, modelId);
    expect(() => resolveChatTarget(target, [{ ...first, revision: 2 }])).toThrow(
      expect.objectContaining({ problem: 'staleBackend' })
    );
  });

  it('refuses a deleted backend rather than falling back to the gateway', () => {
    expect(() => resolveChatTarget(backendTargetId(first, modelId), [])).toThrow(
      expect.objectContaining({ problem: 'deletedBackend' })
    );
  });

  it('refuses a removed model instead of selecting another configured model', () => {
    const target = backendTargetId(first, modelId);
    expect(() => resolveChatTarget(target, [{ ...first, models: [] }])).toThrow(
      expect.objectContaining({ problem: 'missingModel' })
    );
  });

  it('resolves repeated targets without rescanning immutable model ids', () => {
    let modelIdReads = 0;
    const trackedModel = (id: string): BackendModel => ({
      get id() {
        modelIdReads += 1;
        return id;
      },
      name: id,
      tools: false,
      images: false,
      reasoning: false,
    });
    const models = Array.from({ length: 32 }, (_, index) => trackedModel(`model-${index}`));
    const backend = { ...first, id: 'tracked-backend', models };
    const backends = [backend];
    const target = backendTargetId(backend, 'model-31');

    expect(resolveChatTarget(target, backends)).toMatchObject({
      kind: 'custom',
      modelId: 'model-31',
    });
    modelIdReads = 0;

    for (let turn = 0; turn < 100; turn += 1) {
      expect(resolveChatTarget(target, backends)).toMatchObject({
        kind: 'custom',
        modelId: 'model-31',
      });
    }

    expect(modelIdReads).toBeLessThanOrEqual(100);
  });

  it('keeps first-match backend and model selection', () => {
    const firstModel: BackendModel = {
      id: modelId,
      name: 'First',
      tools: false,
      images: false,
      reasoning: false,
    };
    const duplicateModel: BackendModel = { ...firstModel, name: 'Second' };
    const firstBackend: StoredChatBackend = {
      ...first,
      id: 'duplicate',
      baseUrl: 'https://first.example/v1',
      models: [firstModel, duplicateModel],
    };
    const secondBackend: StoredChatBackend = {
      ...first,
      id: 'duplicate',
      baseUrl: 'https://second.example/v1',
      models: [duplicateModel],
    };
    const snapshot = [firstBackend, secondBackend];
    const target = backendTargetId(firstBackend, modelId);

    expect(resolveChatTarget(target, snapshot)).toMatchObject({
      kind: 'custom',
      backend: firstBackend,
      model: firstModel,
      modelId,
    });
  });

  it('resolves against a replacement snapshot without serving stale entries', () => {
    const updatedModel: BackendModel = {
      id: modelId,
      name: 'Updated',
      tools: true,
      images: true,
      reasoning: true,
    };
    const target = backendTargetId(first, modelId);
    const original = [{ ...first }];
    const replaced = [{ ...first, models: [updatedModel] }];

    expect(resolveChatTarget(target, original)).toMatchObject({
      kind: 'custom',
      model: first.models[0],
    });
    expect(resolveChatTarget(target, replaced)).toMatchObject({
      kind: 'custom',
      model: updatedModel,
    });
    expect(resolveChatTarget(target, original)).toMatchObject({
      kind: 'custom',
      model: first.models[0],
    });
  });

  it('preserves custom target error precedence', () => {
    const target = backendTargetId(first, modelId);
    expect(() => resolveChatTarget(target, [])).toThrow(
      expect.objectContaining({ problem: 'deletedBackend' })
    );
    expect(() => resolveChatTarget(target, [{ ...first, revision: 2, models: [] }])).toThrow(
      expect.objectContaining({ problem: 'staleBackend' })
    );
    expect(() => resolveChatTarget(target, [{ ...first, models: [] }])).toThrow(
      expect.objectContaining({ problem: 'missingModel' })
    );
  });

  it.each([
    'backend:server:0:model',
    'backend:server:1:%XX',
    'backend:server:1:',
    'backend:server:9007199254740992:model',
  ])('refuses malformed custom target %s', target => {
    expect(() => decodeBackendTarget(target)).toThrow(
      expect.objectContaining({ problem: 'invalidTarget' })
    );
  });

  it('requires context disclosure across backend identities and endpoint revisions', () => {
    const target = backendTargetId(first, modelId);
    expect(requiresBackendDisclosure('kilo/default', target)).toBe(true);
    expect(requiresBackendDisclosure(target, 'kilo/default')).toBe(true);
    expect(
      requiresBackendDisclosure(target, backendTargetId({ ...first, revision: 2 }, modelId))
    ).toBe(true);
    expect(requiresBackendDisclosure(target, backendTargetId(first, 'another-model'))).toBe(false);
    expect(requiresBackendDisclosure('kilo/one', 'kilo/two')).toBe(false);
  });

  it.each([
    ['local:apple', { provider: 'apple', modelId: 'system' }],
    ['local:android', { provider: 'android', modelId: 'system' }],
    [
      localTargetId('gguf', 'models/Qwen 3:4b.gguf'),
      { provider: 'gguf', modelId: 'models/Qwen 3:4b.gguf' },
    ],
  ])('resolves on-device target %s without consulting backends', (id, expected) => {
    expect(resolveChatTarget(id, [])).toEqual({ kind: 'local', ...expected });
  });

  it.each([
    'local:',
    'local:ios',
    'local:apple:extra',
    'local:gguf:',
    'local:gguf:%XX',
    'local:gguf:a b',
  ])('refuses malformed on-device target %s', target => {
    expect(() => resolveChatTarget(target, [first])).toThrow(
      expect.objectContaining({ problem: 'invalidTarget' })
    );
  });

  it('requires context disclosure between remote and each on-device model', () => {
    const custom = backendTargetId(first, modelId);
    const firstFile = localTargetId('gguf', 'one.gguf');
    expect(requiresBackendDisclosure('kilo/default', 'local:apple')).toBe(true);
    expect(requiresBackendDisclosure('local:apple', 'kilo/default')).toBe(true);
    expect(requiresBackendDisclosure(custom, 'local:apple')).toBe(true);
    expect(requiresBackendDisclosure('local:apple', 'local:android')).toBe(true);
    expect(requiresBackendDisclosure(firstFile, localTargetId('gguf', 'two.gguf'))).toBe(true);
    expect(requiresBackendDisclosure('local:apple', 'local:apple')).toBe(false);
    expect(requiresBackendDisclosure(firstFile, firstFile)).toBe(false);
  });

  it('offers an on-device model only while its provider reports it available', () => {
    const availability = {
      modelId: 'apple-system-language-model',
      contextWindow: 4096,
      maxOutputTokens: 4096,
      systemInstructions: true,
    };
    const status = {
      provider: 'apple',
      targetId: 'local:apple',
      nameKey: 'modelChat.localModels.apple',
      toolUse: { kind: 'unknown' },
    } as const;
    expect(localModelOptions([{ ...status, availability: undefined }], i18n.t)).toEqual([]);
    expect(
      localModelOptions(
        [
          {
            ...status,
            availability: { ...availability, status: 'unavailable', reason: 'model_not_ready' },
          },
        ],
        i18n.t
      )
    ).toEqual([]);
    expect(
      localModelOptions(
        [{ ...status, availability: { ...availability, status: 'available' } }],
        i18n.t
      )
    ).toMatchObject([
      { id: 'local:apple', name: 'Apple Intelligence (on device)', contextWindow: 4096 },
    ]);
  });
});
