import { DEFAULT_CLASSIFIER_MODEL } from '@kilocode/auto-routing-contracts/classifier';
import type {
  EntryType,
  Question,
  Questions,
  SystemOneRequestPayload,
  SystemOneResult,
} from '@typesafe-ai/sdk';
import { z } from 'zod';
import { isWellFormedModelId } from '../model-utils';
import { providerPrivacySchema } from '../provider-privacy';

export const TYPESAFE_MODEL = DEFAULT_CLASSIFIER_MODEL;

// Bare TypeSafe ids accepted before System One models came from OpenRouter's model list.
const SYSTEM_ONE_MODEL_ALIASES: ReadonlyMap<string, string> = new Map([
  ['jev-1.13', TYPESAFE_MODEL],
]);

export const systemOneJsonValueSchema = z.json();

export const systemOneEntrySchema = z.union([
  z.string(),
  z.record(z.string(), systemOneJsonValueSchema),
  z.array(systemOneJsonValueSchema),
  z.null(),
]) satisfies z.ZodType<EntryType>;

export const systemOneQuestionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('noul'),
    instructions: systemOneEntrySchema.optional(),
    criteria: z
      .object({
        true: systemOneEntrySchema.optional(),
        false: systemOneEntrySchema.optional(),
      })
      .nullable()
      .optional(),
  }),
  z.object({
    type: z.literal('choice'),
    instructions: systemOneEntrySchema.optional(),
    criteria: z.record(z.string(), systemOneEntrySchema),
  }),
  z.object({
    type: z.literal('score'),
    instructions: systemOneEntrySchema.optional(),
    criteria: z.tuple([systemOneEntrySchema, systemOneEntrySchema]).rest(systemOneEntrySchema),
  }),
]) satisfies z.ZodType<Question>;

// The largest in-repo System One caller (the auto-routing classifier) sends ~2 KiB of state and
// ~23 KiB of questions across 6 questions, so these limits leave every existing caller admitted
// while bounding the input a single request can carry. Output answers repeat the question criteria
// keys, so a request cannot cost more than the same bytes in and out.
export const SYSTEM_ONE_MAX_STATE_BYTES = 128 * 1024;
export const SYSTEM_ONE_MAX_QUESTIONS_BYTES = 128 * 1024;
export const SYSTEM_ONE_MAX_QUESTIONS = 64;

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}

export const systemOneRequestSchema = z
  .object({
    model: z
      .string()
      .trim()
      .refine(isWellFormedModelId, 'Invalid model id')
      .default(TYPESAFE_MODEL)
      .transform(model => SYSTEM_ONE_MODEL_ALIASES.get(model) ?? model),
    state: systemOneEntrySchema,
    provider: providerPrivacySchema.optional(),
    questions: z
      .record(z.string(), systemOneQuestionSchema)
      .refine(questions => Object.keys(questions).length > 0, 'At least one question is required'),
  })
  .superRefine((request, ctx) => {
    const stateBytes = serializedBytes(request.state);
    if (stateBytes > SYSTEM_ONE_MAX_STATE_BYTES) {
      ctx.addIssue({
        code: 'custom',
        path: ['state'],
        message: `State must be at most ${SYSTEM_ONE_MAX_STATE_BYTES} serialized bytes, received ${stateBytes}`,
      });
    }
    const questionCount = Object.keys(request.questions).length;
    if (questionCount > SYSTEM_ONE_MAX_QUESTIONS) {
      ctx.addIssue({
        code: 'custom',
        path: ['questions'],
        message: `At most ${SYSTEM_ONE_MAX_QUESTIONS} questions are allowed, received ${questionCount}`,
      });
    }
    const questionBytes = serializedBytes(request.questions);
    if (questionBytes > SYSTEM_ONE_MAX_QUESTIONS_BYTES) {
      ctx.addIssue({
        code: 'custom',
        path: ['questions'],
        message: `Questions must be at most ${SYSTEM_ONE_MAX_QUESTIONS_BYTES} serialized bytes, received ${questionBytes}`,
      });
    }
  }) satisfies z.ZodType<SystemOneRequestPayload>;

type OpenRouterSystemOneResult = SystemOneResult<Questions> & {
  id: string;
  provider?: string;
  usage: SystemOneResult<Questions>['usage'] & { cost: number };
};

const probability = z.number().min(0).max(1);
const probabilities = z.record(z.string(), probability);

export const systemOneAnswerSchema = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('noul'), noul: probability }),
  z.looseObject({
    type: z.literal('choice'),
    choice: z.string(),
    confidence: probability,
    probabilities,
  }),
  z.looseObject({
    type: z.literal('score'),
    score: z.number().nonnegative(),
    confidence: probability,
    probabilities,
    legend: z.record(z.string(), systemOneEntrySchema),
  }),
]);

export const systemOneResponseSchema = z.looseObject({
  id: z.string().min(1),
  model: z.string().min(1),
  provider: z.string().optional(),
  answers: z.record(z.string(), systemOneAnswerSchema),
  usage: z.looseObject({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    cost: z.number().nonnegative(),
  }),
}) satisfies z.ZodType<OpenRouterSystemOneResult>;
