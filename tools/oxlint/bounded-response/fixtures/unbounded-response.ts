declare function readBoundedJsonBody(response: Response): Promise<unknown>;

async function directReads(): Promise<void> {
  const response = await fetch('https://upstream.example/api');
  await response.json(); // reported
  await response.text(); // reported
  await response.arrayBuffer(); // reported
  await response.bytes(); // reported
  await response.blob(); // reported
  await (await fetch('https://upstream.example/api')).json(); // reported
  await fetch('https://upstream.example/api').then(async result => result.json()); // reported
  await fetch('https://upstream.example/api').then(result => result.text()); // reported
}

async function derivedReads(): Promise<void> {
  const response = await fetch('https://upstream.example/api');
  const cloned = response.clone();
  await cloned.json(); // reported
  let mutable: Response;
  mutable = await fetch('https://upstream.example/api');
  await mutable.json(); // reported
  await response?.json(); // reported
  await response['json'](); // reported
  await (response as Response).text(); // reported
  const asserted = (await fetch('https://upstream.example/api')) as Response;
  await asserted.blob(); // reported
  await fetch('https://upstream.example/api')
    .then(result => result)
    .then(result => result.json()); // reported
  const globalResponse = await fetch('https://upstream.example/api');
  await readBoundedJsonBody(globalResponse);
  await globalResponse.bytes(); // reported
}

async function typedParameter(response: Response): Promise<unknown> {
  return await response.text(); // reported
}

async function typedLetBinding(): Promise<unknown> {
  let pending: Response;
  pending = new Response('{}');
  return await pending.json(); // reported
}
