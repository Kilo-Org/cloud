const url = 'https://example.test/resource';
const maybeSignal: AbortSignal | undefined = undefined;
const controller = new AbortController();
const maybeInit: RequestInit = {};

export async function invalidOutboundFetches(cond: boolean) {
  await fetch(url); // reported
  await fetch(url, {}); // reported
  await fetch(url, { method: 'POST' }); // reported
  await fetch(url, { signal: undefined }); // reported
  await fetch(url, { signal: null }); // reported
  await fetch(url, { signal: maybeSignal }); // reported
  await fetch(url, { signal: controller.signal }); // reported
  await fetch(url, { signal: maybeSignal ?? undefined }); // reported
  await fetch(url, { signal: cond ? AbortSignal.timeout(1000) : undefined }); // reported
  await fetch(url, { signal: cond && AbortSignal.timeout(1000) }); // reported
  await fetch(url, { signal: getSignal() }); // reported
  await fetch(url, { ...maybeInit }); // reported
  await fetch(url, { ...(cond ? { signal: AbortSignal.timeout(1000) } : {}) }); // reported
  await fetch(url, { ...(cond && { signal: AbortSignal.timeout(1000) }) }); // reported
  await fetch(url, { signal: AbortSignal.timeout(1000), ...maybeInit }); // reported
  await fetch(url, { ...{ signal: cond ? AbortSignal.timeout(1000) : undefined } }); // reported
  await globalThis.fetch(url); // reported
  await fetchGitLabInstance(url, { method: 'POST' }); // reported
  await fetchGitLabInstance(url); // reported
  const initWithoutSignal: RequestInit = { method: 'POST' };
  await fetch(url, initWithoutSignal); // reported
  const maybeOptions = cond ? { signal: AbortSignal.timeout(1000) } : {};
  await fetch(url, maybeOptions); // reported
  await fetch(url, { signal: controller.signal ?? AbortSignal.timeout(1000) }); // reported
  await fetch(url, { signal: controller.signal || AbortSignal.timeout(1000) }); // reported
  await fetch(url, { signal: undefined ?? controller.signal }); // reported
  await fetch(url, { signal: false || controller.signal }); // reported
  let reassignedSignal = AbortSignal.timeout(1000);
  reassignedSignal = controller.signal;
  await fetch(url, { signal: reassignedSignal }); // reported
  let reassignedOptions: RequestInit = { signal: AbortSignal.timeout(1000) };
  reassignedOptions = { method: 'POST' };
  await fetch(url, reassignedOptions); // reported
  const maybeFetch: typeof fetch | null = cond ? fetch : null;
  await (maybeFetch ?? fetch)(url); // reported
  await (maybeFetch || fetch)(url); // reported
  await (cond ? maybeFetch : fetch)(url); // reported
}
