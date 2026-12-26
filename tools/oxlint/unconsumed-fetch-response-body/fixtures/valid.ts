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

async function conditionallyHandlesBothBranches(useJson: boolean) {
  const response = await fetch(url);
  if (!response.ok) {
    return useJson ? await response.json() : await response.text();
  }
  return response;
}

async function guardsAbsentBodyWithLogicalCondition() {
  const response = await fetch(url);
  if (response.ok && !response.body) return 'empty';
  await response.body?.cancel();
  return response;
}

async function handlesResponseDeclaredInTry() {
  try {
    const response = await fetch(url);
    return response;
  } catch {
    return 'error';
  }
}

async function cancelsOnceInDoWhileBody(stop: boolean) {
  const response = await fetch(url);
  do {
    await response.body?.cancel();
  } while (stop);
  return 'ok';
}

async function handlesEverySwitchPath(mode: string) {
  const response = await fetch(url);
  switch (mode) {
    case 'body':
      return await response.json();
    case 'cancel':
      await response.body?.cancel();
      break;
    default:
      return response;
  }
  return 'done';
}

async function returnsBodyThroughLogicalAnd() {
  const response = await fetch(url);
  if (!response.ok) return response && response.body;
  return response;
}

async function pipesBodyToWritable(writable: WritableStream) {
  const response = await fetch(url);
  if (!response.ok) {
    await response.body?.pipeTo(writable);
    return 'failed';
  }
  return response;
}

async function readsBodyThroughReader() {
  const response = await fetch(url);
  if (!response.ok) {
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    return 'failed';
  }
  return response;
}

async function iteratesBodyStream() {
  const response = await fetch(url);
  if (!response.ok) {
    for await (const _chunk of response.body!) {
      break;
    }
    return 'failed';
  }
  return response;
}

async function assignsResponseBeforeExit() {
  let response: Response;
  response = await fetch(url);
  if (!response.ok) {
    await response.body?.cancel();
    return 'failed';
  }
  return response;
}

async function handlesWrappedFetchCallee(githubFetch?: typeof fetch) {
  const response = await (githubFetch ?? fetch)(url);
  if (!response.ok) {
    await response.body?.cancel();
    return 'failed';
  }
  return response;
}

// Fetch-like helper names without a direct `fetch` call are outside the rule's
// scope because syntax cannot distinguish response-returning wrappers from
// ordinary loaders that happen to contain "fetch" in their name.
async function doesNotAnalyzeNamedFetchImplementation(fetchImplementation: typeof fetch) {
  const response = await fetchImplementation(url);
  if (!response.ok) return 'failed';
  return response;
}

async function catchesFetchFailureBeforeResponseExists() {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    return 'fallback';
  }
  await response.body?.cancel();
  return response;
}

async function catchesNarrowConsumeFailureBestEffort() {
  const response = await fetch(url);
  try {
    await response.json();
  } catch {
    return 'fallback';
  }
  return 'ok';
}

async function cancelsInGuardedFinally() {
  const response = await fetch(url);
  try {
    return 'ok';
  } finally {
    try {
      await response.body?.cancel();
    } catch {
      // best effort
    }
  }
}

async function throwsCaughtByHandlingCatch(err: Error) {
  const response = await fetch(url);
  try {
    throw err;
  } catch {
    await response.body?.cancel();
    return 'fallback';
  }
}

async function conditionalTestConsumesBody() {
  const response = await fetch(url);
  if (!response.ok) return (await response.text()) ? 'has-body' : 'empty';
  return response;
}

async function guardsBodyWithImplicitElse() {
  const response = await fetch(url);
  if (response.body) {
    await response.body.cancel();
  }
  return 'ok';
}

async function passesBodyThroughNullishCoalescing() {
  const response = await fetch(url);
  if (!response.ok) return readBoundedJson(response.body ?? null);
  return response;
}

async function passesBodyThroughLogicalOr() {
  const response = await fetch(url);
  if (!response.ok) return readBoundedJson(response.body || null);
  return response;
}

async function sequenceFetchesThenCancelsInDeclaration() {
  let response: Response;
  const done = ((response = await fetch(url)), await response.body?.cancel());
  if (done) return 'ok';
  return response;
}

async function labeledBreakAfterCancel(cond: boolean) {
  const response = await fetch(url);
  done: {
    if (cond) {
      await response.body?.cancel();
      break done;
    }
    await response.body?.cancel();
  }
  return 'ok';
}

async function finalizerPureStatementBeforeCancel() {
  const response = await fetch(url);
  try {
    if (!response.ok) return 'error';
  } finally {
    const cleanup = response.status;
    await response.body?.cancel();
  }
  return response;
}

export {
  assignsResponseBeforeExit,
  cancelsBeforeEveryExit,
  conditionalTestConsumesBody,
  finalizerPureStatementBeforeCancel,
  guardsBodyWithImplicitElse,
  labeledBreakAfterCancel,
  passesBodyThroughLogicalOr,
  passesBodyThroughNullishCoalescing,
  sequenceFetchesThenCancelsInDeclaration,
  cancelsOnceInDoWhileBody,
  cancelsBestEffortBeforeThrow,
  cancelsInFinallyAfterDeclaration,
  cancelsInGuardedFinally,
  cancelsInTryCatch,
  catchesFetchFailureBeforeResponseExists,
  catchesNarrowConsumeFailureBestEffort,
  consumesArrayBuffer,
  throwsCaughtByHandlingCatch,
  consumesBlob,
  conditionallyHandlesBothBranches,
  consumesBytes,
  consumesFormData,
  consumesJson,
  consumesText,
  finallyCancelsBody,
  guardsAbsentBodyWithLogicalCondition,
  doesNotAnalyzeNamedFetchImplementation,
  guardsMissingBody,
  handlesEverySwitchPath,
  handlesWrappedFetchCallee,
  handlesResponseDeclaredInTry,
  helperCallInReturn,
  ignoresUnstoredFetch,
  nonFetchVariable,
  passesBodyToHelper,
  iteratesBodyStream,
  passesResponseToHelper,
  pipesBodyToWritable,
  readsBodyThroughReader,
  returnsBodyThroughLogical,
  returnsBodyThroughLogicalAnd,
  returnsEarlyWithResponse,
};

async function finallyReturnsWhenBodyAbsent() {
  const response = await fetch(url);
  try {
    if (!response.ok) return 'error';
  } finally {
    if (!response.body) return;
    await response.body.cancel();
  }
  return response;
}

async function reassignsReaderFromItsCancel() {
  const response = await fetch(url);
  let reader = response.body!.getReader();
  if (!response.ok) {
    reader = await reader.cancel();
    return 'failed';
  }
  return response;
}

export { finallyReturnsWhenBodyAbsent, reassignsReaderFromItsCancel };

declare function loadCached(input: string): Promise<Response>;
declare function readBoundedJson(input: Response | ReadableStream<Uint8Array> | null): unknown;
declare function inspectAndCancel(response: Response): unknown;
declare function notify(value: unknown): void;
declare function log(value: unknown): void;
declare function validate(): void;
declare function mayThrow(): void;

async function cancelsInClassStaticBlock(flag: boolean) {
  const response = await fetch(url);
  class Cleanup {
    static {
      void response.body?.cancel().catch(() => undefined);
    }
  }
  if (flag) return 'failed';
  return response;
}

async function staticBlockReaderConsumesResponse(flag: boolean) {
  const response = await fetch(url);
  class Cleanup {
    static {
      const reader = response.body!.getReader();
      void reader.read();
    }
  }
  if (flag) return 'failed';
  return response;
}

async function labeledBreakHandledPathPreservesReaderOnFallthrough(
  cond: boolean,
  otherStream: ReadableStream<Uint8Array>
) {
  const response = await fetch(url);
  let reader = otherStream.getReader();
  done: {
    if (cond) {
      await response.body?.cancel();
      break done;
    }
    reader = response.body!.getReader();
  }
  await reader.read();
  return 'ok';
}

async function branchHandledPathPreservesReaderOnUnhandledBranch(
  useResponseBody: boolean,
  otherStream: ReadableStream<Uint8Array>
) {
  const response = await fetch(url);
  let reader = otherStream.getReader();
  if (useResponseBody) {
    reader = response.body!.getReader();
  } else {
    await response.body?.cancel();
  }
  await reader.read();
  if (!response.ok) return 'failed';
  return response;
}
