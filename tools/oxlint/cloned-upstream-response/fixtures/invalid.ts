async function inspect(response: Response): Promise<unknown> {
  await response.clone().json(); // reported
  await response.clone().text(); // reported
  await response.clone().arrayBuffer(); // reported
  await response.clone().blob(); // reported
  await response.clone().formData(); // reported
  await response.clone().bytes(); // reported
  await response.clone()?.json(); // reported
  await (response.clone() as Response).json(); // reported
  await (<Response>response.clone()).text(); // reported
  await response.clone()!['bytes'](); // reported
  await response // reported
    .clone()
    .json();
  return response?.clone()?.text(); // reported
}
