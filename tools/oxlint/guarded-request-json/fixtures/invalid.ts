declare const request: { json(): Promise<unknown> };
declare const req: { json(): Promise<unknown> };
declare const handler: (value: unknown) => unknown;
declare const run: () => void;

export async function unguardedRequestJson() {
  await request.json(); // reported
  await req.json(); // reported
  request.json(); // reported
  void req.json(); // reported
  return request.json(); // reported
}

export async function missingAwait() {
  try {
    return request.json(); // reported
  } catch {
    run();
  }
  try {
    void request.json(); // reported
  } catch {
    run();
  }
  try {
    const pending = req.json(); // reported
    return await pending;
  } catch {
    run();
  }
  try {
    request.json().then(handler); // reported
  } catch {
    run();
  }
}

export async function missingCatch() {
  try {
    await request.json(); // reported
  } finally {
    run();
  }
  try {
    await req.json();
  } catch {
    await request.json(); // reported
  }
}

export async function missingHandler() {
  await request.json().catch(); // reported
  await request.json().catch(undefined); // reported
  await request.json().catch(null); // reported
  await request.json().catch(void 0); // reported
  await req.json().then(handler); // reported
  await req.json().then(handler, undefined); // reported
  req.json().then(handler, null); // reported
  await req.json().finally(run); // reported
}

export async function nestedFunctionBoundary() {
  try {
    const nested = async () => {
      await request.json(); // reported
    };
    await nested();
  } catch {
    run();
  }
  try {
    const parsed = async function () {
      await req.json(); // reported
    };
    void parsed;
  } catch {
    run();
  }
}
