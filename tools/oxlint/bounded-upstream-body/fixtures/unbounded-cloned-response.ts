declare const response: Response;

export const jsonRead = response.clone().json(); // reported
export const textRead = response.clone().text(); // reported
export const arrayBufferRead = response.clone().arrayBuffer(); // reported
export const blobRead = response.clone().blob(); // reported
export const bytesRead = response.clone().bytes(); // reported
export const formDataRead = response.clone().formData(); // reported
export const bracketedRead = response.clone()['json'](); // reported
export const optionalChained = response.clone()?.json(); // reported
export const optionalClone = response?.clone().text(); // reported
export const asserted = (response.clone() as Response).json(); // reported
export const nonNull = response.clone()!.text(); // reported
export const parenthesized = response.clone().json(); // reported
export const multiline = response // reported
  .clone()
  .json();
export const awaited = (await response.clone().text()) as string; // reported
