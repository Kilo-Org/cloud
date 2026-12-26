declare const response: Response;
declare const upstreamResponse: Response;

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
}
