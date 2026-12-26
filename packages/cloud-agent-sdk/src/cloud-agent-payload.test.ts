import { normalizeCloudAgentPayload } from './cloud-agent-payload';

const kiloModel = { providerID: 'kilo', modelID: 'kilo-auto/efficient' };

describe('normalizeCloudAgentPayload', () => {
  it('keeps custom prompt slugs and normalizes legacy aliases', () => {
    expect(
      normalizeCloudAgentPayload({
        type: 'prompt',
        prompt: 'hello',
        mode: 'reviewer',
        model: kiloModel,
      })
    ).toEqual({
      type: 'prompt',
      prompt: 'hello',
      mode: 'reviewer',
      model: 'kilo-auto/efficient',
    });

    expect(
      normalizeCloudAgentPayload({
        type: 'prompt',
        prompt: 'hello',
        mode: 'build',
        model: kiloModel,
      })
    ).toMatchObject({ mode: 'code' });

    expect(
      normalizeCloudAgentPayload({
        type: 'prompt',
        prompt: 'hello',
        mode: 'architect',
        model: kiloModel,
      })
    ).toMatchObject({ mode: 'plan' });
  });

  it('omits an empty prompt variant', () => {
    const result = normalizeCloudAgentPayload({
      type: 'prompt',
      prompt: 'hello',
      mode: 'code',
      model: kiloModel,
      variant: '',
    });
    expect(result).toEqual({
      type: 'prompt',
      prompt: 'hello',
      mode: 'code',
      model: 'kilo-auto/efficient',
    });
  });

  it('rejects a prompt without a mode, without a model, or with a non-Kilo model', () => {
    expect(() =>
      normalizeCloudAgentPayload({ type: 'prompt', prompt: 'hello', model: kiloModel })
    ).toThrow('Cloud Agent mode is required');
    expect(() =>
      normalizeCloudAgentPayload({ type: 'prompt', prompt: 'hello', mode: 'code' })
    ).toThrow('Cloud Agent model is required');
    expect(() =>
      normalizeCloudAgentPayload({
        type: 'prompt',
        prompt: 'hello',
        mode: 'code',
        model: { providerID: 'openrouter', modelID: 'x' },
      })
    ).toThrow('Cloud Agent only supports Kilo models');
  });

  it('forwards command overrides and normalizes the command mode alias', () => {
    expect(
      normalizeCloudAgentPayload({
        type: 'command',
        command: 'review',
        arguments: 'src',
        mode: 'architect',
        model: kiloModel,
        variant: 'low',
      })
    ).toEqual({
      type: 'command',
      command: 'review',
      arguments: 'src',
      mode: 'plan',
      model: 'kilo-auto/efficient',
      variant: 'low',
    });
  });

  it('omits absent command overrides and rejects a supplied non-Kilo model', () => {
    expect(
      normalizeCloudAgentPayload({ type: 'command', command: 'review', arguments: 'src' })
    ).toEqual({ type: 'command', command: 'review', arguments: 'src' });

    expect(
      normalizeCloudAgentPayload({
        type: 'command',
        command: 'review',
        arguments: 'src',
        variant: '',
      })
    ).toEqual({ type: 'command', command: 'review', arguments: 'src' });

    expect(() =>
      normalizeCloudAgentPayload({
        type: 'command',
        command: 'review',
        arguments: 'src',
        model: { providerID: 'openrouter', modelID: 'x' },
      })
    ).toThrow('Cloud Agent only supports Kilo models');
  });
});
