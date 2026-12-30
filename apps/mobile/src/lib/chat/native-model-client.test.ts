import { type ModelEvent } from '@kilocode/harness-sdk';
import { Result, Stream } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { backendFailureKey } from './backend-target';
import { type NativeModelBridge, nativeModelClient } from './native-model-client';
import {
  answerWith,
  AVAILABLE,
  collect,
  fakeBridge,
  request,
} from './native-model-client.test-helpers';

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

async function events(bridge: NativeModelBridge): Promise<ModelEvent[]> {
  const result = await collect(bridge);
  if (Result.isFailure(result)) {
    throw new Error('Expected the answer to finish');
  }
  return [...result.success];
}

async function failureKey(bridge: NativeModelBridge): Promise<string> {
  const result = await collect(bridge);
  if (Result.isSuccess(result)) {
    throw new Error('Expected the answer to fail');
  }
  return backendFailureKey(result.failure);
}

describe('native on-device model client', () => {
  it('sends text-only history without tools and streams one done', async () => {
    const { bridge } = fakeBridge((native, emit) => {
      emit({ id: native.id, kind: 'delta', text: 'Hel' });
      emit({ id: 'another-request', kind: 'delta', text: 'ignored' });
      emit({ id: native.id, kind: 'delta', text: 'lo' });
      emit({
        id: native.id,
        kind: 'done',
        stop: 'end',
        usageSource: 'reported',
        inputTokens: 40,
        outputTokens: 2,
      });
    });
    expect(await events(bridge)).toEqual([
      { kind: 'delta', text: 'Hel' },
      { kind: 'delta', text: 'lo' },
      {
        kind: 'done',
        stop: 'end',
        usage: { inputTokens: 40, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]);
    expect(bridge.generate).toHaveBeenCalledExactlyOnceWith({
      id: expect.any(String),
      system: 'Be brief.\n\nAnswer in English.',
      messages: [
        { role: 'user', text: 'What is Kilo?' },
        { role: 'assistant', text: 'A coding agent.' },
        { role: 'user', text: 'Thanks' },
      ],
      maxTokens: 1000,
    });
  });

  it('accepts coalesced delta text before the terminal event', async () => {
    const { bridge } = fakeBridge((native, emit) => {
      emit({ id: native.id, kind: 'delta', text: 'Hello, world!' });
      emit({
        id: native.id,
        kind: 'done',
        stop: 'end',
        usageSource: 'reported',
        inputTokens: 40,
        outputTokens: 2,
      });
    });
    expect(await events(bridge)).toEqual([
      { kind: 'delta', text: 'Hello, world!' },
      {
        kind: 'done',
        stop: 'end',
        usage: { inputTokens: 40, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]);
  });

  it.each([
    [
      'unavailable',
      { ...AVAILABLE, status: 'unavailable', reason: 'apple_intelligence_disabled' },
      'modelChat.localModels.reasons.appleIntelligenceDisabled',
    ],
    [
      'downloadable even with a stray reason',
      { ...AVAILABLE, status: 'downloadable', reason: 'battery_quota_exceeded' },
      'modelChat.localModels.reasons.downloadable',
    ],
    [
      'downloading even with a stray reason',
      { ...AVAILABLE, status: 'downloading', reason: 'battery_quota_exceeded' },
      'modelChat.localModels.reasons.downloading',
    ],
  ] as const)('fails explicitly when the model is %s at send time', async (_label, answer, key) => {
    const { bridge } = fakeBridge(() => undefined);
    bridge.availability.mockResolvedValue(answer);
    expect(await failureKey(bridge)).toBe(key);
    expect(bridge.generate).not.toHaveBeenCalled();
  });

  it('shows the reason the model gave at send time', async () => {
    const { bridge } = fakeBridge(() => undefined);
    bridge.availability.mockResolvedValue({
      ...AVAILABLE,
      status: 'unavailable',
      reason: 'battery_quota_exceeded',
    });
    expect(await failureKey(bridge)).toBe('modelChat.localModels.reasons.batteryQuota');
    expect(bridge.generate).not.toHaveBeenCalled();
  });

  it('reads a refusal without a reason as unavailable', async () => {
    const { bridge } = fakeBridge(() => undefined);
    bridge.availability.mockResolvedValue({ ...AVAILABLE, status: 'unavailable' });
    expect(await failureKey(bridge)).toBe('modelChat.localModels.unavailable');
    expect(bridge.generate).not.toHaveBeenCalled();
  });

  it('fails explicitly when the availability check itself fails', async () => {
    const { bridge } = fakeBridge(() => undefined);
    bridge.availability.mockRejectedValue(new Error('native failure'));
    expect(await failureKey(bridge)).toBe('modelChat.localModels.reasons.checkFailed');
    expect(bridge.generate).not.toHaveBeenCalled();
  });

  it('reports busy from a rejection that carries no event', async () => {
    const { bridge } = fakeBridge(() => {
      throw Object.assign(new Error('busy'), { code: 'busy' });
    });
    expect(await failureKey(bridge)).toBe('modelChat.localModels.busy');
  });

  it('reports busy from an error event', async () => {
    const { bridge } = fakeBridge((native, emit) => {
      emit({ id: native.id, kind: 'error', reason: 'busy' });
      throw new Error('busy');
    });
    expect(await failureKey(bridge)).toBe('modelChat.localModels.busy');
  });

  // Android rejects or errors with these stable codes; none of them routes elsewhere.
  it.each([
    ['model_download_required', 'modelChat.localModels.reasons.downloadable'],
    ['model_downloading', 'modelChat.localModels.reasons.downloading'],
    ['model_not_ready', 'modelChat.localModels.reasons.modelNotReady'],
    ['model_unavailable', 'modelChat.localModels.unavailable'],
    ['unsupported_os', 'modelChat.localModels.unavailable'],
    ['aicore_incompatible', 'modelChat.localModels.reasons.aicoreUpdateRequired'],
    ['system_update_required', 'modelChat.localModels.reasons.aicoreUpdateRequired'],
    ['apple_intelligence_disabled', 'modelChat.localModels.reasons.appleIntelligenceDisabled'],
    ['device_not_eligible', 'modelChat.localModels.reasons.deviceNotEligible'],
    ['battery_quota_exceeded', 'modelChat.localModels.reasons.batteryQuota'],
    ['check_failed', 'modelChat.localModels.reasons.checkFailed'],
    ['models_unreadable', 'modelChat.localModels.reasons.checkFailed'],
    ['background_use_blocked', 'modelChat.localModels.background'],
    ['busy', 'modelChat.localModels.busy'],
    ['context_exceeded', 'modelChat.localModels.failed'],
    ['generation_failed', 'modelChat.localModels.failed'],
    ['released', 'modelChat.localModels.failed'],
  ])('maps the Android rejection %s to %s', async (code, key) => {
    const { bridge } = fakeBridge(() => {
      throw Object.assign(new Error(code), { code });
    });
    expect(await failureKey(bridge)).toBe(key);
    expect(bridge.generate).toHaveBeenCalledOnce();
  });

  it('shows the background copy when Android stops an answer, and Retry answers after returning', async () => {
    let inFront = false;
    const { bridge } = fakeBridge((native, emit) => {
      emit({ id: native.id, kind: 'delta', text: 'Partial' });
      emit(
        inFront
          ? { id: native.id, kind: 'done', stop: 'end', usageSource: 'counted', inputTokens: 9 }
          : { id: native.id, kind: 'error', reason: 'background_use_blocked' }
      );
    });
    expect(await failureKey(bridge)).toBe('modelChat.localModels.background');

    inFront = true;
    const retried = await events(bridge);
    expect(retried.at(-1)).toMatchObject({ kind: 'done', stop: 'end' });
    expect(bridge.generate).toHaveBeenCalledTimes(2);
  });

  it('turns a failure after streaming began into a stream error with fixed copy', async () => {
    const { bridge } = fakeBridge((native, emit) => {
      emit({ id: native.id, kind: 'delta', text: 'Partial' });
      emit({ id: native.id, kind: 'error', reason: 'guardrail_violation' });
    });
    const result = await collect(bridge);
    expect(Result.isFailure(result) && result.failure.reason).toBe('stream');
    expect(Result.isFailure(result) && backendFailureKey(result.failure)).toBe(
      'modelChat.localModels.failed'
    );
  });

  it.each(['end', 'unknown', 'refusal'])(
    'reports an empty %s completion instead of saving an empty answer',
    async stop => {
      const { bridge } = fakeBridge((native, emit) => {
        emit({ id: native.id, kind: 'done', stop, usageSource: 'unavailable' });
      });
      expect(await failureKey(bridge)).toBe('modelChat.localModels.failed');
    }
  );

  it('reports a whitespace-only completion instead of saving an empty answer', async () => {
    const { bridge } = fakeBridge((native, emit) => {
      emit({ id: native.id, kind: 'delta', text: ' \n ' });
      emit({ id: native.id, kind: 'done', stop: 'end', usageSource: 'unavailable' });
    });
    expect(await failureKey(bridge)).toBe('modelChat.localModels.failed');
  });

  describe('when Foundation Models fails a token generation', () => {
    const failsTokenGeneration = Object.assign(new Error('token_generation_failed'), {
      code: 'token_generation_failed',
    });

    it.each(['token_generation_failed', 'empty_response'])(
      'starts once more after %s before any text, and answers',
      async reason => {
        let attempt = 0;
        const { bridge } = fakeBridge((native, emit) => {
          attempt += 1;
          if (attempt === 1) {
            emit({ id: native.id, kind: 'error', reason });
            throw Object.assign(new Error(reason), { code: reason });
          }
          answerWith({})(native, emit);
        });
        const answered = await events(bridge);
        expect(answered[0]).toEqual({ kind: 'delta', text: 'abcdefg' });
        expect(answered.at(-1)).toMatchObject({ kind: 'done', stop: 'end' });
        const [first, second] = bridge.generate.mock.calls.map(([native]) => native.id);
        expect(bridge.generate).toHaveBeenCalledTimes(2);
        expect(second).not.toBe(first);
      }
    );

    it('does not start again after text arrived', async () => {
      const { bridge } = fakeBridge((native, emit) => {
        emit({ id: native.id, kind: 'delta', text: 'Once upon' });
        emit({ id: native.id, kind: 'error', reason: 'token_generation_failed' });
        throw failsTokenGeneration;
      });
      const result = await collect(bridge);
      expect(Result.isFailure(result) && result.failure.reason).toBe('stream');
      expect(Result.isFailure(result) && backendFailureKey(result.failure)).toBe(
        'modelChat.localModels.failed'
      );
      expect(bridge.generate).toHaveBeenCalledOnce();
    });

    it('shows the failure copy when the second attempt fails too', async () => {
      const { bridge } = fakeBridge(() => {
        throw failsTokenGeneration;
      });
      expect(await failureKey(bridge)).toBe('modelChat.localModels.failed');
      expect(bridge.generate).toHaveBeenCalledTimes(2);
    });
  });
  it('cancels the native request when the stream is interrupted and emits no done', async () => {
    const running = Promise.withResolvers<undefined>();
    const { bridge, emit, listeners } = fakeBridge(
      (native, send) => {
        send({ id: native.id, kind: 'delta', text: 'First' });
      },
      { running: running.promise }
    );
    const taken = await collect(bridge, Stream.take(nativeModelClient(bridge).stream(request), 1));
    const id = bridge.generate.mock.calls[0]?.[0].id ?? '';
    expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith(id);
    expect(listeners.size).toBe(0);
    // A late terminal event from the cancelled request reaches nothing.
    emit({ id, kind: 'done', stop: 'end', usageSource: 'unavailable' });
    running.resolve(undefined);
    expect(Result.isSuccess(taken) && [...taken.success]).toEqual([
      { kind: 'delta', text: 'First' },
    ]);
  });

  it('prefers native usage, then the provider token count, then an estimate', async () => {
    const usageOf = async (bridge: NativeModelBridge) => {
      const done = await events(bridge);
      const last = done.at(-1);
      return last?.kind === 'done' ? last.usage : undefined;
    };
    const countTokens = vi
      .fn<NonNullable<NativeModelBridge['countTokens']>>()
      .mockResolvedValue(77);
    const counted = fakeBridge(
      answerWith({ usageSource: 'counted', inputTokens: 50, outputTokens: 4 }),
      { countTokens }
    );
    expect(await usageOf(counted.bridge)).toMatchObject({ inputTokens: 50, outputTokens: 4 });
    expect(countTokens).not.toHaveBeenCalled();

    const counter = fakeBridge(answerWith({}), { countTokens });
    // Output has no provider count here, so it uses the estimate: ceil(7 / 3).
    expect(await usageOf(counter.bridge)).toMatchObject({ inputTokens: 77, outputTokens: 3 });

    const failingCounter = fakeBridge(answerWith({}), {
      countTokens: vi
        .fn<NonNullable<NativeModelBridge['countTokens']>>()
        .mockRejectedValue(new Error('token_count_unavailable')),
    });
    const promptChars =
      'Be brief.\n\nAnswer in English.'.length +
      'What is Kilo?'.length +
      'A coding agent.'.length +
      'Thanks'.length;
    const estimate = { inputTokens: Math.ceil(promptChars / 3), outputTokens: 3 };
    expect(await usageOf(failingCounter.bridge)).toMatchObject(estimate);

    const noCounter = fakeBridge(answerWith({}), { countTokens });
    noCounter.bridge.availability.mockResolvedValue({ ...AVAILABLE, tokenCounting: false });
    expect(await usageOf(noCounter.bridge)).toMatchObject(estimate);
    expect(countTokens).toHaveBeenCalledOnce();
  });

  it('fails the answer when a bridge resolves without a terminal event', async () => {
    const { bridge } = fakeBridge((native, emit) => {
      emit({ id: native.id, kind: 'delta', text: 'Half' });
      // No done and no error: the promise resolves anyway.
    });
    const result = await collect(bridge);
    expect(Result.isFailure(result) && result.failure.reason).toBe('stream');
    expect(Result.isFailure(result) && backendFailureKey(result.failure)).toBe(
      'modelChat.localModels.failed'
    );
  });
});
