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

const buffer = Buffer.from(bytes);
declare function readEncoding(): string;
const count = 123;
const customObject = { toString: () => '{}' };

export const bufferBase64 = JSON.parse(buffer.toString('base64'));
export const bufferBase64Url = JSON.parse(buffer.toString('base64url'));
export const bufferLatin1 = JSON.parse(buffer.toString('latin1'));
export const bufferHex = JSON.parse(buffer.toString('hex'));
export const bufferUtf16le = JSON.parse(buffer.toString('utf16le'));
export const bufferDynamicEncoding = JSON.parse(buffer.toString(readEncoding()));
export const numberString = JSON.parse(count.toString());
export const numberStringUndefined = JSON.parse(count.toString(undefined));
export const urlString = JSON.parse(new URL('https://example.test').toString());
export const objectString = JSON.parse(customObject.toString());
export const objectStringUndefined = JSON.parse(customObject.toString(undefined));
export const bufferTextNotParsed = buffer.toString('utf8');
export const bufferTextLength = buffer.toString().length;
export const fatalBufferDecode = JSON.parse(
  new TextDecoder('utf-8', { fatal: true }).decode(buffer)
);

declare function parseSchema(value: unknown): unknown;
declare function readStatus(): number;
export const schemaWrappedFatal = parseSchema(
  JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
);
const branchFatalText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
let conditionallyParsedFatal: unknown;
if (readStatus() === 404) {
  conditionallyParsedFatal = JSON.parse(branchFatalText);
}
export const conditionalFatalParse = conditionallyParsedFatal;
export const unknownAssertionFatal = JSON.parse(
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
) as unknown;

let cachedFatalTextDecoder: TextDecoder | null = null;
export function parseCachedFatalWrapper(message: ArrayBuffer): unknown {
  const text = (cachedFatalTextDecoder ??= new TextDecoder('utf-8', {
    fatal: true,
  })).decode(message);
  return JSON.parse(text);
}

let cachedFatalNullDecoder: TextDecoder | null = null;
export const logicalAssignmentFatal = JSON.parse(
  (cachedFatalNullDecoder ??= new TextDecoder('utf-8', { fatal: true })).decode(bytes)
);

const moduleFatalDecoder = new TextDecoder('utf-8', { fatal: true });
export const moduleFatalJson = JSON.parse(moduleFatalDecoder.decode(bytes));

let statementFatalDecoder: TextDecoder | null = null;
statementFatalDecoder ??= new TextDecoder('utf-8', { fatal: true });
const statementFatalText = statementFatalDecoder.decode(bytes);
export const statementLogicalAssignmentFatal = JSON.parse(statementFatalText);

declare function useLegacyDecoderAnd(): boolean;
let cachedAndDecoder: TextDecoder | null = null;
if (useLegacyDecoderAnd()) cachedAndDecoder = new TextDecoder();
const cachedAndText = (cachedAndDecoder &&= new TextDecoder('utf-8', {
  fatal: true,
})).decode(bytes);
export const logicalAssignmentAndFatal = JSON.parse(cachedAndText);
