const url = 'https://example.test/resource';

async function cancelsBeforeEveryExit() {
  const response = await fetch(url);
  if (!response.ok) {
    await response.body?.cancel();
    return 'error';
  }
  await response.body?.cancel();
  return 'ok';
}

async function cancelsBestEffortBeforeThrow() {
  const response = await fetch(url);
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`failed ${response.status}`);
  }
  return response.body;
}

async function cancelsInTryCatch() {
  const response = await fetch(url);
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // best effort
    }
    return 'error';
  }
  return response;
}

async function returnsEarlyWithResponse() {
  const response = await fetch(url);
  if (!response.ok) return response;
  await response.body?.cancel();
  return 'ok';
}

async function consumesJson() {
  const response = await fetch(url);
  if (!response.ok) return await response.json();
  return response;
}

async function consumesText() {
  const response = await fetch(url);
  if (!response.ok) return await response.text();
  return response;
}

async function consumesArrayBuffer() {
  const response = await fetch(url);
  if (!response.ok) return await response.arrayBuffer();
  return response;
}

async function consumesBlob() {
  const response = await fetch(url);
  if (!response.ok) return await response.blob();
  return response;
}

async function consumesFormData() {
  const response = await fetch(url);
  if (!response.ok) return await response.formData();
  return response;
}

async function consumesBytes() {
  const response = await fetch(url);
  if (!response.ok) return await response.bytes();
  return response;
}

async function passesResponseToHelper() {
  const response = await fetch(url);
  if (!response.ok) return readBoundedJson(response);
  return response;
}

async function passesBodyToHelper() {
  const response = await fetch(url);
  if (!response.ok) {
    return readBoundedJson(response.body);
  }
  return response;
}

async function guardsMissingBody() {
  const response = await fetch(url);
  if (!response.body) return 'empty';
  if (response.body === null) throw new Error('empty');
  await response.body.cancel();
  return 'ok';
}

async function finallyCancelsBody() {
  const response = await fetch(url);
  try {
    if (!response.ok) return 'error';
    throw new Error(`failed ${response.status}`);
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
}

async function nonFetchVariable() {
  const response = await loadCached(url);
  if (!response.ok) return 'fallback';
  await response.body?.cancel();
  return response;
}

async function ignoresUnstoredFetch() {
  await fetch(url);
  return 'ok';
}

async function helperCallInReturn() {
  const response = await fetch(url);
  if (!response.ok) return inspectAndCancel(response);
  return response;
}

async function returnsBodyThroughLogical() {
  const response = await fetch(url);
  if (!response.ok) return response.body ?? null;
  return response;
}

async function cancelsInFinallyAfterDeclaration() {
  const response = await fetch(url);
  try {
    await response.json();
  } catch {
    return 'invalid';
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
  return 'ok';
}

export {
  cancelsBeforeEveryExit,
  cancelsBestEffortBeforeThrow,
  cancelsInFinallyAfterDeclaration,
  cancelsInTryCatch,
  consumesArrayBuffer,
  consumesBlob,
  consumesBytes,
  consumesFormData,
  consumesJson,
  consumesText,
  finallyCancelsBody,
  guardsMissingBody,
  helperCallInReturn,
  ignoresUnstoredFetch,
  nonFetchVariable,
  passesBodyToHelper,
  passesResponseToHelper,
  returnsBodyThroughLogical,
  returnsEarlyWithResponse,
};

declare function loadCached(input: string): Promise<Response>;
declare function readBoundedJson(input: Response | ReadableStream<Uint8Array> | null): unknown;
declare function inspectAndCancel(response: Response): unknown;
