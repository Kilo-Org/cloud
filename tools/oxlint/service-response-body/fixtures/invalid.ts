declare const url: string;
declare const flag: boolean;

async function directFetch(): Promise<unknown> {
  await (await fetch(url)).json(); // reported
  await (await fetch(url)).text(); // reported
  await (await fetch(url)).arrayBuffer(); // reported
  await (await fetch(url)).blob(); // reported
  await (await fetch(url)).formData(); // reported
  await (await fetch(url)).bytes(); // reported
  await (await globalThis.fetch(url)).json(); // reported
  await (await fetch(url)).clone().json(); // reported
  await (await fetch(url))?.clone()?.text(); // reported
  return (await fetch(url)).body?.cancel();
}

async function variables(): Promise<unknown> {
  const response = await fetch(url);
  await response.json(); // reported
  await response.text(); // reported
  await response['arrayBuffer'](); // reported
  await response.clone().blob(); // reported
  await (response as Response).formData(); // reported
  await (<Response>response).bytes(); // reported
  await response!.json(); // reported
  await response?.text(); // reported

  let assigned: Response;
  assigned = await fetch(url);
  await assigned.json(); // reported
  await assigned.clone().text(); // reported

  const alias = response;
  await alias.json(); // reported

  const cloned = response.clone();
  await cloned.text(); // reported

  const candidate = flag ? response : response.clone();
  await candidate.json(); // reported
  await (response ?? response.clone()).text(); // reported
  await (0, response).arrayBuffer(); // reported
  return null;
}

async function assignmentExpression(): Promise<unknown> {
  let captured: Response;
  return (captured = await fetch(url)).json(); // reported
}

async function clonedParameter(response: Response): Promise<unknown> {
  await response.clone().json(); // reported
  await (response.clone() as Response)?.text(); // reported
  return response.body?.cancel();
}

function localVariable(): Promise<unknown> {
  const response = { json: async () => ({}) };
  return response.json();
}
