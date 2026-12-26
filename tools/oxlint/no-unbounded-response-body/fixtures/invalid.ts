const url = 'https://example.test/resource';

export async function unboundedResponseReads() {
  const response = await fetch(url);
  await response.json(); // reported
  await response.text(); // reported
  await response.arrayBuffer(); // reported
  await response.bytes(); // reported
  await response.blob(); // reported
  await response['json'](); // reported
  await response[`text`](); // reported
  await response?.json(); // reported
  await response!.text(); // reported
  await (await fetch(url)).json(); // reported
  await ((await fetch(url)) as Response).text(); // reported
  await globalThis.fetch(url).then(response => response); // ignored: no body read
}

export async function typedResponseReads(response: Response, maybe: Response | undefined) {
  await response.json(); // reported
  await maybe?.text(); // reported
  await (response as Response).arrayBuffer(); // reported
}

export async function assignedTypedResponse() {
  let response: Response;
  response = await fetch(url);
  await response.json(); // reported
}

export function destructuredRead(response: () => Response) {
  void response;
}
