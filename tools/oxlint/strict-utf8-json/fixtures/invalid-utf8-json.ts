const bytes = new Uint8Array([123, 125]);
const decoder = new TextDecoder();
const utf8Decoder = new TextDecoder('utf-8');
const falseDecoder = new TextDecoder('utf-8', { fatal: false });
const decoded = new TextDecoder().decode(bytes);
const decodedFromBinding = decoder.decode(bytes);

declare function readOptions(): TextDecoderOptions;
const dynamicDecoder = new TextDecoder('utf-8', readOptions());

export const directDefault = JSON.parse(new TextDecoder().decode(bytes)); // reported
export const directUtf8 = JSON.parse(new TextDecoder('utf-8').decode(bytes)); // reported
export const directUpper = JSON.parse(new TextDecoder('UTF-8').decode(bytes)); // reported
export const directGlobal = JSON.parse(new globalThis.TextDecoder().decode(bytes)); // reported
export const fromDecoder = JSON.parse(decoder.decode(bytes)); // reported
export const fromUtf8 = JSON.parse(utf8Decoder.decode(bytes)); // reported
export const fromFalse = JSON.parse(falseDecoder.decode(bytes)); // reported
export const fromDynamic = JSON.parse(dynamicDecoder.decode(bytes)); // reported
export const fromDecoded = JSON.parse(decoded); // reported
export const fromBinding = JSON.parse(decodedFromBinding); // reported
export const globalParse = globalThis.JSON.parse(new TextDecoder().decode(bytes)); // reported
export const bracketParse = JSON['parse'](new TextDecoder().decode(bytes)); // reported

declare function readBody(): Promise<Uint8Array>;
declare const schema: { safeParse(value: unknown): unknown };
const moduleDecoder = new TextDecoder();

export async function awaitedDecodeJson() {
  return JSON.parse(new TextDecoder().decode(await readBody())); // reported
}

export function moduleDecoderJson(input: Uint8Array) {
  return JSON.parse(moduleDecoder.decode(input)); // reported
}

export function rawBindingJson(input: Uint8Array) {
  const raw = new TextDecoder().decode(input);
  return schema.safeParse(JSON.parse(raw)); // reported
}
