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

function recordAttempt() {}
function notify(value: unknown) {}
function log(value: unknown) {}
function validate() {}
function mayThrow() {}

function formatStatus(status: number) {
  return `status ${status}`;
}

export {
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
