import { z } from 'zod';

export const factoryOperationSchema = z.strictObject({
  grantId: z.uuid(),
  keyHash: z.hash('sha256'),
  intentHash: z.hash('sha256'),
});

const requestId = z.string().min(1).max(128);
export const factoryQuestionReplySchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('answer'),
    questionId: requestId,
    answers: z.array(z.array(z.string())),
  }),
  z.strictObject({ action: z.literal('reject'), questionId: requestId }),
]);

const factoryQuestionSchema = z.looseObject({ id: requestId, sessionID: z.string() });

export function factoryQuestions(questions: readonly unknown[], kiloSessionId: string) {
  return questions.flatMap(question => {
    const parsed = factoryQuestionSchema.safeParse(question);
    return parsed.success && parsed.data.sessionID === kiloSessionId ? [parsed.data] : [];
  });
}

const factoryOperationReceiptSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('message'),
    intentHash: z.hash('sha256'),
    messageId: z.string(),
  }),
  z.strictObject({ kind: z.literal('question'), intentHash: z.hash('sha256') }),
  z.strictObject({
    kind: z.literal('stop'),
    intentHash: z.hash('sha256'),
    messageIds: z.array(z.string()),
    dropped: z.number(),
    interrupted: z.boolean(),
  }),
]);

export function factoryOperationReceipt(storage: DurableObjectStorage['kv'], keyHash: string) {
  const value = storage.get(`factory_operation/${keyHash}`);
  return value === undefined ? undefined : factoryOperationReceiptSchema.parse(value);
}

export function storeFactoryOperation(
  storage: DurableObjectStorage['kv'],
  keyHash: string,
  receipt: z.infer<typeof factoryOperationReceiptSchema>
): void {
  storage.put(`factory_operation/${keyHash}`, receipt);
}

const questionFenceSchema = z.strictObject({
  messageId: z.string(),
  attemptId: z.string(),
});
const factoryQuestionReceiptSchema = z.union([
  questionFenceSchema.extend({ state: z.enum(['pending', 'closed', 'abandoned']) }),
  questionFenceSchema.extend({
    keyHash: z.hash('sha256'),
    action: z.enum(['answer', 'reject']),
    retryAt: z.number(),
    state: z.enum(['dispatching', 'accepted', 'settled', 'stale']),
  }),
]);

export function factoryQuestionReceipt(storage: DurableObjectStorage['kv'], questionId: string) {
  const value = storage.get(`factory_question/${questionId}`);
  return value === undefined ? undefined : factoryQuestionReceiptSchema.parse(value);
}

export function storeFactoryQuestion(
  storage: DurableObjectStorage['kv'],
  questionId: string,
  receipt: z.infer<typeof factoryQuestionReceiptSchema>
): void {
  storage.put(`factory_question/${questionId}`, receipt);
}
