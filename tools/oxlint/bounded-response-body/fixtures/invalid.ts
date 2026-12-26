declare const response: Response;
declare const upstreamResponse: Response;
declare const condition: boolean;

function makeUpstreamResponse(): Response {
  return response;
}

function makeNullableResponse(): Response | null {
  return response;
}

function inferredUpstreamResponse() {
  return response;
}

const arrowUpstreamResponse = (): Response => response;

async function unboundedReads(httpResponse: Response) {
  await response.clone().json(); // reported
  await response.clone().text(); // reported
  await response.clone().arrayBuffer(); // reported
  await response.clone().blob(); // reported
  await response.clone().formData(); // reported
  await response.clone().bytes(); // reported
  await response?.clone()?.json(); // reported
  await (response.clone() as Response).text(); // reported
  await response['clone']()['json'](); // reported
  await (response as Response).clone().arrayBuffer(); // reported
  await response.clone()!.blob(); // reported
  await upstreamResponse.clone().formData(); // reported
  await httpResponse.clone().bytes(); // reported
  await new Response('{}').clone().json(); // reported

  const clone = response.clone();
  await clone.text(); // reported
  const alias = clone;
  await alias.json(); // reported
  let wrapped = response.clone() as unknown as Response;
  await wrapped.bytes(); // reported

  await makeUpstreamResponse().clone().json(); // reported
  const helperFailed = makeNullableResponse();
  if (helperFailed) await helperFailed.clone().text(); // reported
  await arrowUpstreamResponse().clone().bytes(); // reported
  await inferredUpstreamResponse().clone().blob(); // reported

  const conditionalClone = condition ? response.clone() : response.clone();
  await conditionalClone.json(); // reported
  const logicalClone = condition && response.clone();
  await logicalClone.text(); // reported
  const fallbackClone = response.clone() ?? response.clone();
  await fallbackClone.formData(); // reported

  let assignedClone;
  assignedClone = response.clone();
  await assignedClone.arrayBuffer(); // reported
}
