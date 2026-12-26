declare const response: Response;
declare function readBoundedErrorBody(response: Response): Promise<unknown>;
declare function readTextPrefix(response: Response, maxChars: number): Promise<string>;
declare function passAlong(response: Response): void;
declare const clone: Response;

export async function boundedReads() {
  const body = await readBoundedErrorBody(response.clone());
  const prefix = await readTextPrefix(response.clone(), 16);
  const directJson = await response.json();
  const directText = await response.text();
  const other = await response.clone();
  passAlong(response.clone());
  const reader = response.clone().body?.getReader();
  const result = await readBoundedErrorBody(clone);
  return { body, prefix, directJson, directText, other, reader, result };
}

export const cloneOnly = response.clone();
export const headers = response.clone().headers;
