declare function readBoundedJsonBody(response: Response): Promise<unknown>;
declare function loadValue(): Promise<unknown>;
declare const untypedValue: unknown;

let laterAssigned: unknown;
function readsBeforeAssignment(): Promise<unknown> {
  return laterAssigned.json(); // reported
}

async function assignAfterReader(): Promise<void> {
  laterAssigned = await fetch('https://upstream.example/api');
}

async function directReads(): Promise<void> {
  const response = await fetch('https://upstream.example/api');
  await response.json(); // reported
  await response.text(); // reported
  await response.arrayBuffer(); // reported
  await response.bytes(); // reported
  await response.blob(); // reported
  await response.formData(); // reported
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
  await Promise.resolve()
    .then(() => fetch('https://upstream.example/api'))
    .then(result => result.json()); // reported
  await Promise.resolve()
    .then(() => response)
    .then(result => result.text()); // reported
  let inline: Response;
  await (inline = await fetch('https://upstream.example/api')).json(); // reported
  let seq: unknown;
  await ((seq = await fetch('https://upstream.example/api')), seq).json(); // reported
  let chainedA: unknown;
  let chainedB: unknown;
  chainedA = chainedB = await fetch('https://upstream.example/api');
  await chainedA.bytes(); // reported
  const castResponse = (await loadValue()) as Response;
  await castResponse.json(); // reported
  await (untypedValue as Response).text(); // reported
}

async function typedParameter(response: Response): Promise<unknown> {
  return await response.text(); // reported
}

async function typedLetBinding(): Promise<unknown> {
  let pending: Response;
  pending = new Response('{}');
  return await pending.json(); // reported
}
