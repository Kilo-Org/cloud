export async function directFetchReads(url: string): Promise<unknown> {
  const response = await fetch(url);
  await response.json(); // reported
  await response.text(); // reported
  await response.arrayBuffer(); // reported
  await response.blob(); // reported
  await response.formData(); // reported
  await response.bytes(); // reported
  return response.status;
}

export async function globalThisFetchRead(url: string): Promise<unknown> {
  const response = await globalThis.fetch(url);
  return response.json(); // reported
}

export async function reassignedResponse(url: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    throw new Error('fetch failed');
  }
  return response.text(); // reported
}

export async function aliasedResponse(url: string): Promise<unknown> {
  const original = await fetch(url);
  const alias = original;
  return alias.arrayBuffer(); // reported
}

export async function assertedResponse(url: string): Promise<unknown> {
  const asserted = (await fetch(url)) as Response;
  await (asserted as Response).blob(); // reported
  return asserted.bytes(); // reported
}

export async function parenthesizedAndChained(url: string): Promise<unknown> {
  await (await fetch(url)).json(); // reported
  await (await fetch(url))?.text(); // reported
  const response = (await globalThis.fetch(url)) as Response;
  await response.clone().json(); // reported
  const cloned = response.clone();
  return cloned.formData(); // reported
}

export async function computedAndThen(url: string): Promise<unknown> {
  const response = await fetch(url);
  await response['arrayBuffer'](); // reported
  return fetch(url).then(result => result.json()); // reported
}
