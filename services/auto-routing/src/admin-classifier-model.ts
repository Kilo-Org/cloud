import {
  UpdateClassifierModelRequestSchema,
  type AutoRoutingClassifierModelResponse,
} from '@kilocode/auto-routing-contracts';
import type { Context, Handler } from 'hono';
import { DEFAULT_CLASSIFIER_MODEL } from '@kilocode/auto-routing-contracts/classifier';
import {
  getClassifierModelInfo,
  getRegionalClassifierModel,
  setClassifierModel,
  setRegionalClassifierModel,
} from './classifier-config';
import type { ClassifierModelInfo } from './classifier-config';
import type { HonoEnv } from './hono-env';
import { readRegionalClassifierKey } from './regional-classifier-key';
import { requestContext } from './secrets';

const REGIONAL_KEY_WAIT_MS = 2_000;

async function classifierModelResponse(
  c: Context<HonoEnv>,
  info: ClassifierModelInfo | Promise<ClassifierModelInfo>,
  savedRegionalModel?: string | null
): Promise<AutoRoutingClassifierModelResponse> {
  const [modelInfo, regionalModel, keyConfigured] = await Promise.all([
    info,
    // KV may not serve a value yet that this request just wrote.
    savedRegionalModel === undefined ? getRegionalClassifierModel(c.env) : savedRegionalModel,
    readRegionalClassifierKey(c.env, requestContext(c), REGIONAL_KEY_WAIT_MS).then(
      key => key !== null,
      () => null
    ),
  ]);
  return {
    model: modelInfo.model,
    override: modelInfo.override,
    benchmarkWinner: modelInfo.benchmarkWinner,
    defaultModel: DEFAULT_CLASSIFIER_MODEL,
    regional: {
      model: regionalModel,
      keyConfigured,
    },
  };
}

export const getClassifierModelHandler: Handler<HonoEnv> = async c => {
  return c.json(await classifierModelResponse(c, getClassifierModelInfo(c.env, requestContext(c))));
};

export const putClassifierModelHandler: Handler<HonoEnv> = async c => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = UpdateClassifierModelRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid classifier model' }, 400);
  }

  if ('regionalModel' in parsed.data) {
    const { regionalModel } = parsed.data;
    await setRegionalClassifierModel(c.env, regionalModel);
    return c.json(
      await classifierModelResponse(
        c,
        getClassifierModelInfo(c.env, requestContext(c)),
        regionalModel
      )
    );
  }

  const info = await setClassifierModel(c.env, parsed.data.model, requestContext(c));
  if (!info) {
    return c.json({ error: 'Invalid classifier model' }, 400);
  }

  return c.json(await classifierModelResponse(c, info));
};
