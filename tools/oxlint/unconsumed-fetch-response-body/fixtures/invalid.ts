const url = 'https://example.test/resource';

async function returnsWithoutHandlingBody() {
  const response = await fetch(url);
  if (response.ok) return 'ok'; // reported
  await response.body?.cancel();
  return 'failed';
}

async function throwsWithoutHandlingBody() {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`failed ${response.status}`); // reported
  }
  return response; // passes the response out
}

async function exitsBeforeConsumption() {
  const response = await fetch(url);
  if (response.status === 404) return null; // reported
  return response.text();
}

async function helperDoesNotReceiveResponse() {
  const response = await fetch(url);
  if (response.ok) return formatStatus(response.status); // reported
  return response;
}

async function conditionalExitOnlyOnOnePath() {
  const response = await fetch(url);
  if (response.ok) {
    await response.json();
  } else {
    return 'unavailable'; // reported
  }
  return response;
}

async function finallyWithoutCancel() {
  const response = await fetch(url);
  try {
    if (response.ok) return true; // reported
  } finally {
    recordAttempt();
  }
  await response.body?.cancel();
  return false;
}

async function cancelsOnlyOneBranch() {
  const response = await fetch(url);
  if (response.ok) {
    await response.body?.cancel();
    return true;
  }
  return false; // reported
}

async function nestedFunctionReturnIsNotAnEarlyExit() {
  const response = await fetch(url);
  const compare = () => {
    return 1;
  };
  if (compare() > 0) return 'done'; // reported
  return response;
}

async function conditionalHandlingMissesFallback(useJson: boolean) {
  const response = await fetch(url);
  if (!response.ok) return useJson ? await response.json() : 'fallback'; // reported
  return response;
}

async function cancelsOnlyWhenRetry(retry: boolean) {
  const response = await fetch(url);
  if (!response.ok) {
    retry && (await response.body?.cancel());
    return 'failed'; // reported
  }
  return response;
}

async function finallyCancelsOnlyWhenRetry(retry: boolean) {
  const response = await fetch(url);
  try {
    if (!response.ok) return 'failed'; // reported
  } finally {
    if (retry) await response.body?.cancel();
  }
  await response.body?.cancel();
  return 'ok';
}

async function catchAfterValidationBeforeCancel() {
  const response = await fetch(url);
  try {
    validate();
    await response.body?.cancel();
  } catch {
    return 'fallback'; // reported
  }
  return 'ok';
}

async function declarationInsideTryCatch() {
  try {
    const response = await fetch(url);
    mayThrow();
    return response;
  } catch {
    return 'fallback'; // reported
  }
}

async function declarationInSwitchCase(mode: string) {
  switch (mode) {
    case 'fetch':
      const response = await fetch(url);
      if (mode) return 'failed'; // reported
      return response;
    default:
      return null;
  }
}

async function declarationInForInitializer() {
  for (let response = await fetch(url); ;) {
    return 'failed'; // reported
  }
}

async function passesConditionalToHelper(debug: boolean) {
  const response = await fetch(url);
  if (!response.ok) {
    notify(debug ? response : null);
    return 'failed'; // reported
  }
  return response;
}

async function passesLogicalToHelper() {
  const response = await fetch(url);
  if (!response.ok) {
    log(response.body && response.body.locked);
    return 'failed'; // reported
  }
  return response;
}

async function passesSequenceToHelper(fallback: Response) {
  const response = await fetch(url);
  if (!response.ok) {
    notify((response, fallback));
    return 'failed'; // reported
  }
  return response;
}

async function returnsLogicalFallback(cacheEntry: Response | undefined) {
  const response = await fetch(url);
  if (!response.ok) return cacheEntry ?? response; // reported
  return response;
}

async function doWhileTestRunsAfterBody(stop: boolean) {
  const response = await fetch(url);
  do {
    if (stop) return 'stop'; // reported
  } while (await response.json());
}

async function forUpdateRunsAfterBody(shouldExit: boolean) {
  const response = await fetch(url);
  for (let index = 0; shouldExit; await response.json()) {
    if (shouldExit) return 'skip'; // reported
  }
  return response;
}

async function ignoresWrappedFetchCallee(githubFetch?: typeof fetch) {
  const response = await (githubFetch ?? fetch)(url);
  if (!response.ok) return 'failed'; // reported
  return response;
}

async function assignmentFormEarlyExit() {
  let response: Response;
  response = await fetch(url);
  if (!response.ok) return 'failed'; // reported
  return response;
}

async function guardedBodyLeaksOnElse() {
  const response = await fetch(url);
  if (response.ok && response.body) {
    await response.body?.cancel();
    return 'ok';
  } else {
    return 'fallback'; // reported
  }
}

async function throwsIdentifierInsideTry(err: Error) {
  const response = await fetch(url);
  try {
    throw err;
  } catch {
    return 'fallback'; // reported
  }
}

async function sequenceThrowsBeforeCancelInTry() {
  const response = await fetch(url);
  try {
    (mayThrow(), await response.body?.cancel());
  } catch {
    return 'fallback'; // reported
  }
  return 'ok';
}

async function cancelArgumentThrowsBeforeCancel() {
  const response = await fetch(url);
  try {
    await response.body?.cancel(mayThrow());
  } catch {
    return 'fallback'; // reported
  }
  return 'ok';
}

async function finalizerStatementThrowsBeforeCancel() {
  const response = await fetch(url);
  try {
    if (!response.ok) return 'error'; // reported
  } finally {
    recordAttempt();
    await response.body?.cancel();
  }
  return response;
}

async function doWhileContinueSkipsCancel(skip: boolean, cond: boolean) {
  const response = await fetch(url);
  do {
    if (skip) continue;
    await response.body?.cancel();
  } while (cond);
  return 'failed'; // reported
}

async function forContinueSkipsCancel(skip: boolean, cond: boolean) {
  const response = await fetch(url);
  for (; cond;) {
    if (skip) continue;
    await response.body?.cancel();
  }
  return 'failed'; // reported
}

async function logicalAssignmentOnlyCancelsConditionally(cached: unknown) {
  const response = await fetch(url);
  if (!response.ok) {
    cached ||= await response.body?.cancel();
    return 'failed'; // reported
  }
  return response;
}

async function optionalCalleeSkipsHandling(helper?: (response: Response) => unknown) {
  const response = await fetch(url);
  if (!response.ok) {
    helper?.(response);
    return 'failed'; // reported
  }
  return response;
}

async function optionalMemberSkipsHandling(maybe?: Record<string, unknown>) {
  const response = await fetch(url);
  if (!response.ok) {
    maybe?.[await response.body!.cancel()];
    return 'failed'; // reported
  }
  return response;
}

async function arrayElementThrowsBeforeCancel() {
  const response = await fetch(url);
  try {
    await Promise.all([log(response.status), response.body?.cancel()]);
  } catch {
    return 'fallback'; // reported
  }
  return 'ok';
}

async function reassignedReaderReadsOtherStream(otherStream: ReadableStream<Uint8Array>) {
  const response = await fetch(url);
  let reader = response.body!.getReader();
  reader = otherStream.getReader();
  await reader.read();
  if (!response.ok) return 'failed'; // reported
  return response;
}

async function switchCaseTestThrowsBeforeCancel(kind: string) {
  const response = await fetch(url);
  try {
    switch (kind) {
      case validate(kind):
        await response.body?.cancel();
        break;
      default:
        break;
    }
    await response.text();
  } catch {
    return 'fallback'; // reported
  }
  return 'ok';
}

async function sequenceThrowsAfterFetchAssignment() {
  let response: Response;
  try {
    ((response = await fetch(url)), mayThrow());
  } catch {
    return 'fallback'; // reported
  }
  return response;
}

async function helperCalledBeforeFetchAssignment(flag: boolean) {
  let response: Response | undefined;
  (notify(response), (response = await fetch(url)));
  if (flag) return 'ok'; // reported
  return response;
}

async function labeledBreakSkipsCancel(cond: boolean) {
  const response = await fetch(url);
  done: {
    if (cond) break done;
    await response.body?.cancel();
  }
  return 'done'; // reported
}

async function finalizerConditionalBreakKeepsUnhandledBreak(cond: boolean, other: boolean) {
  for (let i = 0; i < 1; i++) {
    const response = await fetch(url);
    try {
      if (cond) break;
      await response.body!.cancel();
    } finally {
      if (other) {
        await response.body!.cancel();
        break;
      }
    }
  }
  return 'done'; // reported
}

async function finalizerFallsThroughPreservesBreak() {
  for (;;) {
    const response = await fetch(url);
    try {
      break;
    } finally {
      recordAttempt();
    }
  }
  return 'done'; // reported
}

async function labeledContinueSkipsInnerTest(flag: boolean) {
  const response = await fetch(url);
  outer: do {
    do {
      continue outer;
    } while (await response.json());
  } while (flag);
  return 'leak'; // reported
}

async function readerReassignmentInBranch(
  useResponseBody: boolean,
  otherStream: ReadableStream<Uint8Array>
) {
  const response = await fetch(url);
  let reader = otherStream.getReader();
  if (useResponseBody) {
    reader = response.body!.getReader();
  }
  await reader.read();
  if (!response.ok) return 'failed'; // reported
  return response;
}

async function nestedReaderReassignment(otherStream: ReadableStream<Uint8Array>) {
  const response = await fetch(url);
  let reader = response.body!.getReader();
  if ((reader = otherStream.getReader())) {
    notify(reader);
  }
  await reader.read();
  if (!response.ok) return 'failed'; // reported
  return response;
}

async function helperArgumentBeforeAssignment(flag: boolean) {
  let response: Response | undefined;
  notify(response, ((response = await fetch(url)), 0));
  if (flag) return 'ok'; // reported
  return response;
}

async function helperArgumentMayThrowBeforeHandling() {
  const response = await fetch(url);
  if (!response.ok) return inspectAndCancel(response, mayThrow()); // reported
  return response;
}

async function forBackTestThrowsWhileUnhandled(items: string[]) {
  try {
    for (let i = 0; validate(items[i]); i++) {
      const response = await fetch(items[i]);
    }
  } catch {
    return 'fallback'; // reported
  }
}

async function loopBackEdgeReachesEarlyReturn(urls: string[], skip: boolean) {
  for (const url of urls) {
    if (!url) return 'empty'; // reported
    const response = await fetch(url);
    if (skip) continue;
    await response.body?.cancel();
  }
}

async function finalizerPatternDefaultThrows(options: { timeout?: number }) {
  const response = await fetch(url);
  try {
    if (!response.ok) return 'error'; // reported
  } finally {
    const { timeout = mayThrow() } = options;
    await response.body?.cancel();
  }
  return response;
}

async function finalizerClassHeritageThrows() {
  const response = await fetch(url);
  try {
    if (!response.ok) return 'error'; // reported
  } finally {
    class Cleanup {
      static {
        mayThrow();
      }
    }
    await response.body?.cancel();
  }
  return response;
}

async function switchFallthroughReaderState(
  kind: string,
  flag: boolean,
  otherStream: ReadableStream<Uint8Array>
) {
  const response = await fetch(url);
  let reader = otherStream.getReader();
  switch (kind) {
    case 'a':
      reader = response.body!.getReader();
    // falls through
    case 'b':
      await reader.read();
      break;
    default:
      await response.body?.cancel();
  }
  if (flag) return 'failed'; // reported
  return response;
}

async function patternDefaultThrowsBeforeCancel(options: { timeout?: number }) {
  const response = await fetch(url);
  try {
    const { timeout = mayThrow() } = options;
    await response.body?.cancel();
  } catch {
    return 'fallback'; // reported
  }
  return response;
}

async function loopBindingPatternThrowsBeforeCancel(items: { timeout?: number }[]) {
  const response = await fetch(url);
  try {
    for (const { timeout = mayThrow() } of items) {
      await response.body?.cancel();
    }
  } catch {
    return 'fallback'; // reported
  }
  return response;
}

async function whileReaderReassignmentMissesZeroIteration(
  cond: boolean,
  flag: boolean,
  otherStream: ReadableStream<Uint8Array>
) {
  const response = await fetch(url);
  let reader = otherStream.getReader();
  while (cond) {
    reader = response.body!.getReader();
    await reader.read();
  }
  await reader.read();
  if (flag) return 'failed'; // reported
  return response;
}

async function forOfReaderReassignmentMissesZeroIteration(
  items: string[],
  flag: boolean,
  otherStream: ReadableStream<Uint8Array>
) {
  const response = await fetch(url);
  let reader = otherStream.getReader();
  for (const item of items) {
    reader = response.body!.getReader();
    await reader.read();
    notify(item);
  }
  await reader.read();
  if (flag) return 'failed'; // reported
  return response;
}

async function classStaticBlockThrowsBeforeCancel() {
  const response = await fetch(url);
  try {
    class Cleanup {
      static {
        mayThrow();
      }
    }
    await response.body?.cancel();
  } catch {
    return 'fallback'; // reported
  }
  return response;
}

function recordAttempt() {}
function notify(value: unknown) {}
function log(value: unknown) {}
function validate() {}
function mayThrow() {}
function inspectAndCancel(value: unknown, other: unknown) {
  return value ?? other;
}

function formatStatus(status: number) {
  return `status ${status}`;
}

export {
  classStaticBlockThrowsBeforeCancel,
  forOfReaderReassignmentMissesZeroIteration,
  loopBindingPatternThrowsBeforeCancel,
  patternDefaultThrowsBeforeCancel,
  switchFallthroughReaderState,
  whileReaderReassignmentMissesZeroIteration,
  arrayElementThrowsBeforeCancel,
  finalizerFallsThroughPreservesBreak,
  finalizerPatternDefaultThrows,
  finalizerClassHeritageThrows,
  forBackTestThrowsWhileUnhandled,
  helperArgumentBeforeAssignment,
  helperArgumentMayThrowBeforeHandling,
  labeledContinueSkipsInnerTest,
  loopBackEdgeReachesEarlyReturn,
  nestedReaderReassignment,
  readerReassignmentInBranch,
  doWhileContinueSkipsCancel,
  finalizerConditionalBreakKeepsUnhandledBreak,
  finalizerStatementThrowsBeforeCancel,
  forContinueSkipsCancel,
  helperCalledBeforeFetchAssignment,
  labeledBreakSkipsCancel,
  logicalAssignmentOnlyCancelsConditionally,
  optionalCalleeSkipsHandling,
  optionalMemberSkipsHandling,
  reassignedReaderReadsOtherStream,
  sequenceThrowsAfterFetchAssignment,
  switchCaseTestThrowsBeforeCancel,
  cancelsOnlyOneBranch,
  assignmentFormEarlyExit,
  cancelsOnlyWhenRetry,
  catchAfterValidationBeforeCancel,
  conditionalHandlingMissesFallback,
  conditionalExitOnlyOnOnePath,
  declarationInForInitializer,
  declarationInSwitchCase,
  declarationInsideTryCatch,
  doWhileTestRunsAfterBody,
  finallyCancelsOnlyWhenRetry,
  forUpdateRunsAfterBody,
  exitsBeforeConsumption,
  finallyWithoutCancel,
  cancelArgumentThrowsBeforeCancel,
  guardedBodyLeaksOnElse,
  helperDoesNotReceiveResponse,
  ignoresWrappedFetchCallee,
  nestedFunctionReturnIsNotAnEarlyExit,
  passesConditionalToHelper,
  passesLogicalToHelper,
  passesSequenceToHelper,
  returnsLogicalFallback,
  returnsWithoutHandlingBody,
  sequenceThrowsBeforeCancelInTry,
  throwsIdentifierInsideTry,
  throwsWithoutHandlingBody,
};

async function finalizerOverwritesReaderBeforeBreak(
  cond: boolean,
  otherStream: ReadableStream<Uint8Array>
) {
  const response = await fetch(url);
  let reader = otherStream.getReader();
  do {
    try {
      reader = response.body!.getReader();
      break;
    } finally {
      reader = otherStream.getReader();
    }
  } while (cond);
  await reader.read();
  return 'ok'; // reported
}

async function bindingDefaultOnlyCancelsWhenUndefined(options: { cleanup?: unknown }) {
  const response = await fetch(url);
  const { cleanup = response.body?.cancel() } = options;
  void cleanup;
  return 'failed'; // reported
}

async function forOfPatternDefaultMissesZeroIteration(
  items: { cleanup?: unknown }[],
  flag: boolean
) {
  const response = await fetch(url);
  for (const { cleanup = response.body?.cancel() } of items) {
    void cleanup;
  }
  if (flag) return 'failed'; // reported
  return response;
}

async function classStaticBlockConditionalCancel(flag: boolean) {
  const response = await fetch(url);
  class Cleanup {
    static {
      if (flag) {
        void response.body?.cancel();
      }
    }
  }
  return 'failed'; // reported
}

async function classStaticBlockThrowBeforeCancel(flag: boolean) {
  const response = await fetch(url);
  class Cleanup {
    static {
      if (flag) throw new Error('boom'); // reported
      void response.body?.cancel();
    }
  }
  return response;
}
