declare const request: { json(): Promise<unknown> };
declare const req: { json(): Promise<unknown> };
declare const res: { json(): Promise<unknown> };
declare const Response: { json(value: unknown): unknown };
declare const NextResponse: { json(value: unknown): unknown };
declare const JSON: { parse(value: string): unknown };
declare const handler: (value: unknown) => unknown;
declare const onRejected: (error: unknown) => void;
declare const run: () => void;
declare const rawBody: string;

export async function caughtJson() {
  try {
    await res.json();
  } catch {}
}

export function caughtViaCatchHandler() {
  res.json().catch(handler);
  res.json().catch(() => undefined);
  res.json().then(handler, onRejected);
  res.json().then(undefined, onRejected);
  res.json().catch(onRejected).then(handler);
  res.json().finally(run).catch(onRejected);
}

export async function caughtViaCatchInsideAwait() {
  await res.json().catch(handler);
  await res.json().then(handler, onRejected);
  await res['json']().catch(onRejected);
}

export function serializers() {
  Response.json({ ok: true });
  NextResponse.json({ ok: true });
  return NextResponse;
}

export function excludedRequestJson() {
  request.json();
  req.json();
}

export function caughtJsonParse() {
  try {
    JSON.parse(rawBody);
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(rawBody);
  } catch {
    run();
    return undefined;
  }
  try {
    try {
      return JSON.parse(rawBody);
    } finally {
      run();
    }
  } catch {
    return undefined;
  }
}
