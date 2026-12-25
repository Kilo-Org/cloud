const url = 'https://example.test/resource';

const fetchWithTimeout = (target: string): Promise<Response> => fetch(target);
const cancelUnreadBody = (response: Response): void => {
  void response.body?.cancel();
};
const readBody = async (body: ReadableStream<Uint8Array>): Promise<string> =>
  new TextDecoder().decode(await new Response(body).arrayBuffer());
const serviceStub = {
  fetch: (request: Request): Promise<Response> => fetch(request),
};

export async function finallyCancellation() {
  let response: Response;
  try {
    response = await fetchWithTimeout(url);
  } catch {
    return { ok: false };
  }
  try {
    if (!response.ok) {
      return { ok: false };
    }
    return { ok: true };
  } finally {
    await response.body?.cancel();
  }
}

export async function perBranchCancellation() {
  const response = await fetch(url);
  if (response.status === 403) {
    await response.body?.cancel();
    return { ok: false };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { ok: false };
  }
  const data = await response.json();
  return { ok: true, data };
}

export async function consumptionVariants() {
  const text = await fetch(url);
  await text.text();
  const buffer = await fetch(url);
  await buffer.arrayBuffer();
  const bytes = await fetch(url);
  await bytes.bytes();
  const blob = await fetch(url);
  await blob.blob();
  const form = await fetch(url);
  await form.formData();
  const stream = await fetch(url);
  const reader = stream.body!.getReader();
  return { reader };
}

export async function helperDisposal() {
  const response = await fetch(url);
  cancelUnreadBody(response);
  if (!response.ok) {
    return { ok: false };
  }
  return { ok: true };
}

export async function helperDisposalThroughBody() {
  const response = await fetch(url);
  if (!response.body) {
    return { ok: true };
  }
  await readBody(response.body);
  return { ok: true };
}

export async function forwardedResponses() {
  const first = await fetch(url);
  if (!first.ok) {
    return first;
  }
  await first.body?.cancel();
  const second = await fetch(url);
  return new Response(second.body, { status: second.status });
}

export async function nullishBodyGuards() {
  const first = await fetch(url);
  if (!first.body) {
    return { ok: false };
  }
  await first.body.cancel();

  const second = await fetch(url);
  if (second.body === null || second.body === undefined) {
    return { ok: false };
  }
  await second.body.cancel();

  const third = await fetch(url);
  if (third.body !== null) {
    return new Response(third.body, { status: third.status });
  }

  const fourth = await fetch(url);
  if (fourth.body !== null && fourth.body !== undefined) {
    return new Response(fourth.body, { status: fourth.status });
  }
  return { ok: false };
}

export async function returnsBeforeFetchAssignment() {
  const credential = await Promise.resolve(true);
  if (!credential) {
    return { ok: false };
  }
  const response = await fetch(url);
  await response.body?.cancel();
  return { ok: true };
}

export async function nestedCallbackReturn() {
  const response = await fetch(url);
  const values = [1, 2].map(value => {
    if (value > 1) return value * 2;
    return value;
  });
  await response.body?.cancel();
  return values;
}

export async function untrackedObjectFetch() {
  const response = await serviceStub.fetch(new Request(url));
  if (!response.ok) {
    return { ok: false };
  }
  return { ok: true };
}

export async function fetchCatchReturn() {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    return { ok: false };
  }
  try {
    return { ok: true };
  } finally {
    cancelUnreadBody(response);
  }
}

export async function nullishLogicalOrElseGuard(shouldSkip: boolean) {
  const response = await fetch(url);
  if (response.body !== null || shouldSkip) {
    await response.body?.cancel();
    return { ok: true };
  }
  return { ok: false };
}

export async function nullishLogicalAndConsequentGuard(shouldRead: boolean) {
  const response = await fetch(url);
  if (!response.body && shouldRead) {
    return { ok: false };
  }
  await response.body?.cancel();
  return { ok: true };
}

export async function negatedLogicalOrGuard(shouldSkip: boolean) {
  const response = await fetch(url);
  if (!(response.body || shouldSkip)) {
    return { ok: false };
  }
  await response.body?.cancel();
  return { ok: true };
}

export async function negatedLogicalAndGuard(shouldSkip: boolean) {
  const response = await fetch(url);
  if (!(!response.body && shouldSkip)) {
    await response.body?.cancel();
    return { ok: true };
  }
  return { ok: false };
}

export async function nestedLogicalGuards(shouldSkip: boolean) {
  const response = await fetch(url);
  if ((!response.body && shouldSkip) || response.body === null) {
    return { ok: false };
  }
  await response.body?.cancel();
  return { ok: true };
}

export async function disposeInsideAssignmentBranch(cond: boolean) {
  let response: Response | undefined;
  if (cond) {
    response = await fetch(url);
    await response.body?.cancel();
  }
  return { ok: true };
}

export async function returnInSiblingBranch(cond: boolean) {
  let response: Response;
  if (cond) {
    response = await fetch(url);
    return response;
  } else {
    return { ok: false };
  }
}

export async function switchCaseDisposal(status: number) {
  const response = await fetch(url);
  switch (status) {
    case 204:
      await response.body?.cancel();
      return { ok: true };
    default:
      return response;
  }
}
