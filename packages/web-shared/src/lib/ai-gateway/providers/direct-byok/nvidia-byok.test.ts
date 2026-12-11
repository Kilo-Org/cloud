import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import nvidiaByok from './nvidia-byok';

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

const reportCompatHackMock = jest.mocked(reportCompatHack);

describe('NVIDIA BYOK compat hack report', () => {
  beforeEach(() => {
    reportCompatHackMock.mockClear();
  });

  function transform(body: Record<string, unknown>) {
    const request = {
      kind: 'chat_completions',
      body: { model: 'nvidia/model', messages: [], ...body },
    } as GatewayRequest;
    nvidiaByok.transformRequest({ request } as unknown as Parameters<
      typeof nvidiaByok.transformRequest
    >[0]);
    return request;
  }

  it('reports the unsupported fields it removes', () => {
    const request = transform({ safety_identifier: 's', prompt_cache_key: 'k' });

    expect(request.body).not.toHaveProperty('safety_identifier');
    expect(request.body).not.toHaveProperty('prompt_cache_key');
    expect(reportCompatHackMock).toHaveBeenCalledTimes(1);
    expect(reportCompatHackMock).toHaveBeenCalledWith('nvidia-byok-unsupported-fields-removed', {
      model: 'nvidia/model',
      removed: ['safety_identifier', 'prompt_cache_key'],
    });
  });

  it('does not report a request without those fields', () => {
    transform({});

    expect(reportCompatHackMock).not.toHaveBeenCalledWith(
      'nvidia-byok-unsupported-fields-removed',
      expect.anything()
    );
  });
});
