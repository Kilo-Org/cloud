declare const request: { json(): Promise<unknown> };
declare const req: { json(): Promise<unknown> };
declare const response: { json(): Promise<unknown> };
declare const res: { json(): Promise<unknown> };
declare const workerResponse: { json(): Promise<unknown> };
declare const cloned: { json(): Promise<unknown> };
declare const handler: (value: unknown) => unknown;
declare const onRejected: (error: unknown) => void;
declare const run: () => void;

export async function caughtRequestJson() {
  try {
    await request.json();
  } catch {}
  try {
    const body = await req.json();
    return body;
  } catch (error) {
    return error;
  }
  try {
    await (request.json() as Promise<unknown>);
  } catch {}
  try {
    try {
      await request.json();
    } finally {
      run();
    }
  } catch {
    run();
  }
  try {
    await request.json().then(handler);
  } catch {}
  try {
    const parsed = await request.json().catch(() => undefined);
    return parsed;
  } catch {}
}

export function caughtViaCatchHandler() {
  request.json().catch(handler);
  request.json().catch(() => undefined);
  request.json().then(handler).catch(onRejected);
  request.json().then(handler, onRejected);
  request.json().then(undefined, onRejected);
  request.json().catch(onRejected).then(handler);
  request.json().finally(run).catch(onRejected);
}

export async function caughtViaCatchInsideAwait() {
  await request.json().catch(handler);
  await request.json().then(handler, onRejected);
  await req.json().catch(onRejected).then(handler);
  await request['json']().catch(onRejected);
}

export function responseJsonCalls() {
  response.json();
  res.json();
  workerResponse.json();
  cloned.json();
}

export async function responseJsonAwaits() {
  await response.json();
  await res.json();
  await workerResponse.json();
  await cloned.json();
}
