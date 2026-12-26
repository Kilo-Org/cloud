type Cancellable = {
  cancel(reason?: unknown): Promise<void>;
};
type StreamLike = Cancellable & {
  getReader(): Cancellable;
};

declare const body: StreamLike;
declare const stream: StreamLike;
declare const reader: Cancellable;
declare const activeReader: Cancellable;
declare const requestBody: Cancellable;
declare const response: {
  body: StreamLike | null;
  stream: StreamLike;
  reader: Cancellable;
};
declare const handler: () => void;

export async function unguardedAwaitedCancels() {
  await body.cancel(); // reported
  await stream.cancel(); // reported
  await reader.cancel(); // reported
  await activeReader.cancel(); // reported
  await requestBody.cancel(); // reported
  await response.body?.cancel(); // reported
  await response.body!.cancel(); // reported
  await (response.body as StreamLike).cancel(); // reported
  await (response.body?.cancel() as Promise<void>); // reported
  await response['body']?.cancel(); // reported
  await response.body?.[`cancel`](); // reported
  await reader['cancel' as const](); // reported
  await activeReader[`cancel` as const](); // reported
  await response.body?.['cancel'](); // reported
  await response.body?.[`cancel` as const](); // reported
  await response.stream.cancel(); // reported
  await response.reader.cancel(); // reported
  await response.body?.getReader().cancel(); // reported
  await reader?.cancel(); // reported
  await activeReader.cancel().then(handler); // reported
  await activeReader.cancel().then(handler, undefined); // reported
  await activeReader.cancel().then(handler, null); // reported
  await activeReader.cancel().then(handler, void 0); // reported
  await activeReader.cancel().catch(); // reported
  await activeReader.cancel().catch(undefined); // reported
  await activeReader.cancel().finally(handler); // reported
  await activeReader.cancel().then(handler).finally(handler); // reported
  try {
    await reader.cancel(); // reported
  } finally {
    handler();
  }
  try {
    handler();
  } catch {
    await reader.cancel(); // reported
  }
  try {
    const nested = async () => {
      await reader.cancel(); // reported
    };
    await nested();
  } catch {
    handler();
  }
}
