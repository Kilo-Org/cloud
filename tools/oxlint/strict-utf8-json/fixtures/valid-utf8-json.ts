const bytes = new Uint8Array([123, 125]);

const fatalDecoder = new TextDecoder('utf-8', { fatal: true });
const fatalOptions = { fatal: true };
const configuredDecoder = new TextDecoder('utf-8', fatalOptions);
const utf16Decoder = new TextDecoder('utf-16le');
const unfatalDecoder = new TextDecoder();
const nonFatalOptions = { fatal: false };

export const directFatal = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
export const defaultEncodingFatal = JSON.parse(
  new TextDecoder(undefined, { fatal: true }).decode(bytes)
);
export const globalFatal = JSON.parse(
  new globalThis.TextDecoder('utf-8', { fatal: true }).decode(bytes)
);
export const bindingFatal = JSON.parse(fatalDecoder.decode(bytes));
export const optionsBindingFatal = JSON.parse(configuredDecoder.decode(bytes));
const fatalText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
export const decodedVariableFatal = JSON.parse(fatalText);

// Explicit non-UTF-8 encodings are not required to set fatal: true.
export const utf16Json = JSON.parse(utf16Decoder.decode(bytes));
export const directUtf16 = JSON.parse(new TextDecoder('utf-16le').decode(bytes));

// Non-fatal decoders that do not flow into JSON.parse are not reported.
export const textOnly = unfatalDecoder.decode(bytes);
export const textLength = unfatalDecoder.decode(bytes).length;
export const parsedLiteral = JSON.parse('{}');
export const parsedString = JSON.parse(String(bytes));
export const unrelatedDecode = { decode: (value: string) => value };
export const parsedUnrelated = JSON.parse(unrelatedDecode.decode('{}'));
export const ignoredOptions = nonFatalOptions;

declare function readBody(): Promise<Uint8Array>;
declare const schema: { safeParse(value: unknown): unknown };
const moduleFatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

export async function awaitedFatalJson() {
  return JSON.parse(
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await readBody())
  );
}

export function moduleFatalDecoderJson(input: Uint8Array) {
  return JSON.parse(moduleFatalDecoder.decode(input));
}

export function rawBindingFatalJson(input: Uint8Array) {
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(input);
  return schema.safeParse(JSON.parse(raw));
}
