const url = 'https://example.test/resource';

const fetchWithTimeout = (target: string): Promise<Response> => fetch(target);

export async function directFetchEarlyReturn() {
  const response = await fetch(url);
  if (!response.ok) {
    return { ok: false }; // reported
  }
  return response;
}

export async function globalFetchStatusReturn() {
  const response = await globalThis.fetch(url);
  return { ok: response.ok }; // reported
}

export async function letResponseWithSwitch() {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    return { ok: false };
  }
  switch (response.status) {
    case 204:
      return { ok: true }; // reported
    default:
      return { ok: false }; // reported
  }
}

export async function successOnlyBodyRead() {
  const response = await fetchWithTimeout(url);
  if (!response.ok) {
    return { ok: false }; // reported
  }
  const data = await response.json();
  return { ok: true, data };
}

export async function finalReturnDiscardsBody() {
  const response = await fetch(url);
  if (response.status >= 500) {
    return { ok: false }; // reported
  }
  return { ok: true }; // reported
}

export async function disposedBranchDoesNotCoverLaterReturns() {
  const response = await fetch(url);
  if (response.status === 403) {
    await response.body?.cancel();
    return { ok: false };
  }
  if (!response.ok) {
    return { ok: false }; // reported
  }
  return { ok: true }; // reported
}

export async function nullishLogicalOrGuardDoesNotCoverReturn(shouldSkip: boolean) {
  const response = await fetch(url);
  if (!response.body || shouldSkip) {
    return { ok: false }; // reported
  }
  await response.body.cancel();
  return { ok: true };
}

export async function nullishLogicalAndElseGuard(enabled: boolean) {
  const response = await fetch(url);
  if (response.body !== null && enabled) {
    await response.body.cancel();
    return { ok: true };
  }
  return { ok: false }; // reported
}

export async function guardBeforeReassignment() {
  let response: Response = await fetch(url);
  if (response.body !== null) {
    return response;
  }
  response = await fetch(url);
  return { ok: true }; // reported
}

export async function disposeBeforeReassignmentInBothBranches(cond: boolean) {
  let response: Response = await fetch(url);
  if (cond) {
    await response.body?.cancel();
    response = await fetch(url);
  } else {
    await response.body?.cancel();
    response = await fetch(url);
  }
  return { ok: true }; // reported
}

export async function nullishLogicalOrElseLeak(shouldSkip: boolean) {
  const response = await fetch(url);
  if (!response.body || shouldSkip) {
    await response.body?.cancel();
    return { ok: false };
  }
  return { ok: true }; // reported
}

export async function nonNullLogicalAndConsequentLeak(shouldSkip: boolean) {
  const response = await fetch(url);
  if (response.body !== null && shouldSkip) {
    return { ok: false }; // reported
  }
  await response.body?.cancel();
  return { ok: true };
}

export async function negatedLogicalOrConsequent(shouldSkip: boolean) {
  const response = await fetch(url);
  if (!(response.body && shouldSkip)) {
    return { ok: false }; // reported
  }
  await response.body?.cancel();
  return { ok: true };
}

export async function negatedLogicalAndAlternate(shouldSkip: boolean) {
  const response = await fetch(url);
  if (!(!response.body || shouldSkip)) {
    await response.body?.cancel();
    return { ok: true };
  }
  return { ok: false }; // reported
}

export async function mixedLogicalConsequent(shouldSkip: boolean) {
  const response = await fetch(url);
  if ((!response.body && shouldSkip) || response.body) {
    return { ok: false }; // reported
  }
  return { ok: true };
}

export async function mixedLogicalAlternate(shouldSkip: boolean) {
  const response = await fetch(url);
  if ((response.body || shouldSkip) && !response.body) {
    return { ok: false };
  }
  return { ok: true }; // reported
}
