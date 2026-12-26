import {
  buildContextLengthByModelId as sharedBuildContextLengthByModelId,
  buildContextLengthByProviderAndModel as sharedBuildContextLengthByProviderAndModel,
  resolveContextWindow as sharedResolveContextWindow,
} from '@kilocode/cloud-agent-sdk/model-context-lengths';
import {
  buildContextLengthByModelId,
  buildContextLengthByProviderAndModel,
  resolveContextWindow,
} from './model-context-lengths';

describe('cloud-agent-next model context length re-exports', () => {
  it('re-exports the shared SDK helpers without drifting', () => {
    expect(buildContextLengthByModelId).toBe(sharedBuildContextLengthByModelId);
    expect(buildContextLengthByProviderAndModel).toBe(sharedBuildContextLengthByProviderAndModel);
    expect(resolveContextWindow).toBe(sharedResolveContextWindow);
  });
});
