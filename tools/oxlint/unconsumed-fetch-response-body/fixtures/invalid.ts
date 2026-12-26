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

function recordAttempt() {}

function formatStatus(status: number) {
  return `status ${status}`;
}

export {
  cancelsOnlyOneBranch,
  conditionalExitOnlyOnOnePath,
  exitsBeforeConsumption,
  finallyWithoutCancel,
  helperDoesNotReceiveResponse,
  nestedFunctionReturnIsNotAnEarlyExit,
  returnsWithoutHandlingBody,
  throwsWithoutHandlingBody,
};
