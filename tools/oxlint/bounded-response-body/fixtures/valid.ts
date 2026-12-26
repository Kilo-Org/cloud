declare const response: Response;
declare const request: Request;
declare function readBoundedErrorBody(response: Response): Promise<unknown>;
declare function inspectClone(clone: Response): Promise<unknown>;
declare function otherHelper(value: unknown): void;

function requestHelper(): Request {
  return request;
}

function responseMetadata() {
  return {
    clone() {
      return { json: async () => ({}) };
    },
  };
}

async function boundedReads(input: Request, httpResponse: Response) {
  await readBoundedErrorBody(response.clone());
  await readBoundedErrorBody(httpResponse.clone());
  const boundedBody = await readBoundedErrorBody(response.clone());
  otherHelper(boundedBody);
  await inspectClone(response.clone());
  otherHelper(response.clone());

  void response.clone().body?.getReader();
  void (await response.clone().body?.getReader()?.read());
  const cloned = response.clone();
  await readBoundedErrorBody(cloned);
  void cloned.body?.getReader();
  void (await cloned.body?.getReader()?.read());

  await response.json();
  await response.text();
  await response.arrayBuffer();
  await response.blob();
  await response.formData();
  await response.bytes();
  await response.body?.getReader()?.read();

  await request.clone().text();
  await request.clone().formData();
  await request.clone().json();
  await request?.clone()?.arrayBuffer();
  await input.clone().blob();
  await input.clone().bytes();
  await new Request('https://example.test').clone().json();
  const clonedRequest = request.clone();
  await clonedRequest.text();
  await clonedRequest.formData();

  await requestHelper().clone().text();
  const metadata = responseMetadata();
  await metadata.clone().json();
}
