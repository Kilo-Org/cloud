import { REASONING_TOGGLE } from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-options';
import { UserByokTestModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import byteplusCoding, { BYTEPLUS_CODING_MODEL_IDS } from './byteplus-coding';
import { formatDirectByokModelId } from './index';

const DEPRECATED_MODEL_IDS = ['bytedance-seed-code', 'kimi-k2.5', 'glm-5.1', 'gpt-oss-120b'];

describe('BytePlus Coding direct BYOK provider', () => {
  it('exposes exactly the current Coding Plan models', async () => {
    const models = await byteplusCoding.models();

    expect(models.map(model => model.id)).toEqual([
      'dola-seed-2.0-pro',
      'dola-seed-2.0-lite',
      'dola-seed-2.0-code',
      'glm-5.2',
      'glm-5.3-flash',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
      'deepseek-v4.1-flash',
    ]);
    expect(models.find(model => model.id === 'glm-5.3-flash')).toMatchObject({
      name: 'GLM-5.3-Flash',
      flags: ['vision', 'reasoning'],
      context_length: 1024000,
      reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
    });
  });

  it('does not expose models BytePlus deprecated', async () => {
    const ids = (await byteplusCoding.models()).map(model => model.id);

    for (const id of DEPRECATED_MODEL_IDS) expect(ids).not.toContain(id);
  });

  it('exports the canonical id of every model', async () => {
    const models = await byteplusCoding.models();

    expect(BYTEPLUS_CODING_MODEL_IDS).toEqual(
      models.map(model => formatDirectByokModelId(byteplusCoding, model))
    );
  });

  it('tests keys against a model in the list', async () => {
    const ids = (await byteplusCoding.models()).map(model => model.id);

    expect(ids).toContain(UserByokTestModels['byteplus-coding']);
  });

  it('declares the reasoning toggle on the models that expose a thinking switch', async () => {
    const models = await byteplusCoding.models();

    for (const id of ['glm-5.2', 'deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-v4.1-flash']) {
      expect(models.find(model => model.id === id)?.reasoning_options).toBe(REASONING_TOGGLE);
    }
  });
});
