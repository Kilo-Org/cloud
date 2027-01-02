declare const res: { json(): Promise<unknown> };
declare const cloned: { json(): Promise<unknown> };
declare const JSON: { parse(value: string): unknown };
declare const handler: (value: unknown) => unknown;
declare const onRejected: (error: unknown) => void;
declare const run: () => void;
declare const rawBody: string;

export async function unguardedJson() {
  await res.json(); // reported
  res.json(); // reported
  void cloned.json(); // reported
  return res.json(); // reported
}

export async function missingAwait() {
  try {
    return res.json(); // reported
  } catch {
    run();
  }
  try {
    res.json().then(handler); // reported
  } catch {
    run();
  }
}

export async function missingCatch() {
  try {
    await res.json(); // reported
  } finally {
    run();
  }
  try {
    await res.json();
  } catch {
    await res.json(); // reported
  }
}

export async function missingHandler() {
  await res.json().catch(); // reported
  await res.json().catch(undefined); // reported
  await res.json().catch(null); // reported
  await res.json().then(handler); // reported
  await res.json().then(handler, undefined); // reported
  await res.json().finally(run); // reported
}

export function unguardedJsonParse() {
  JSON.parse(rawBody); // reported
}

export async function missingJsonParseCatch() {
  try {
    JSON.parse(rawBody); // reported
  } finally {
    run();
  }
  try {
    JSON.parse(rawBody);
  } catch {
    JSON.parse(rawBody); // reported
  }
}

export async function nestedFunctionBoundary() {
  try {
    const nested = async () => {
      await res.json(); // reported
      JSON.parse(rawBody); // reported
    };
    await nested();
  } catch {
    run();
  }
}
