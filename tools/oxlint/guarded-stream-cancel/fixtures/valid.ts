type Cancellable = {
  cancel(reason?: unknown): Promise<void>;
};
type StreamLike = Cancellable & {
  getReader(): Cancellable;
};

declare const body: StreamLike;
declare const reader: Cancellable;
declare const activeReader: Cancellable;
declare const api: Cancellable;
declare const timer: Cancellable;
declare const job: Cancellable;
declare const response: {
  body: StreamLike | null;
  stream: StreamLike;
  reader: Cancellable;
};
declare const handler: () => void;
declare const onRejected: (error: unknown) => void;

export async function guardedAwaitedCancels() {
  try {
    await body.cancel();
  } catch {}
  try {
    await response.body?.cancel();
  } catch {}
  try {
    await response.body?.getReader().cancel();
  } catch {}
  try {
    try {
      await reader.cancel();
    } finally {
      handler();
    }
  } catch {
    handler();
  }
  await reader.cancel().catch(handler);
  await reader.cancel().catch(() => undefined);
  await reader.cancel().then(handler, onRejected);
  await reader.cancel().then(handler).catch(onRejected);
  await reader.cancel().finally(handler).catch(onRejected);
  await reader.cancel().catch(onRejected).then(handler);
  await response.body?.cancel().catch(onRejected);
  await response['body']?.[`cancel`]().catch(onRejected);
  await response['body']?.cancel().catch(onRejected);
  await reader['cancel' as const]().catch(onRejected);
  await activeReader[`cancel` as const]().catch(onRejected);
  await response['body']?.['cancel']().catch(onRejected);
  await response.body?.[`cancel` as const]().catch(onRejected);
  await response.body?.['cancel']().catch(onRejected);
  await response.body?.getReader().cancel().catch(onRejected);
  await (reader.cancel() as Promise<void>).catch(onRejected);
  await activeReader.cancel().catch(onRejected);
}

export function nonAwaitedCancels() {
  body.cancel();
  void body.cancel();
  const cancelled = activeReader.cancel('too slow');
  void cancelled.catch(() => undefined);
  reader.cancel().then(handler);
  response.body?.cancel();
}

export async function nonStreamCancels() {
  await api.cancel();
  await timer.cancel();
  await job.cancel();
  void api.cancel();
  api.cancel().catch(handler);
}
