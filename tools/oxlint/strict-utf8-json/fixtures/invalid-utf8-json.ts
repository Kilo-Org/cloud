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

declare function readBody(): Promise<string>;

let reassignedDecoder: TextDecoder;
reassignedDecoder = new TextDecoder('utf-8');
export const fromReassignedDecoder = JSON.parse(reassignedDecoder.decode(bytes)); // reported

let assignedDecodedText: string;
assignedDecodedText = new TextDecoder().decode(bytes);
export const fromAssignedDecodedText = JSON.parse(assignedDecodedText); // reported

export const bufferFromUtf8 = JSON.parse(Buffer.from(bytes).toString('utf8')); // reported-buffer
const bufferConcat = Buffer.concat([Buffer.from(bytes)]);
export const bufferConcatDefault = JSON.parse(bufferConcat.toString()); // reported-buffer
const globalBuf = globalThis.Buffer.from(bytes);
export const globalUndefined = JSON.parse(globalBuf.toString(undefined)); // reported-buffer
const subarrayBuf = Buffer.from(bytes).subarray(0);
export const parsedSubarray = JSON.parse(subarrayBuf.toString()); // reported-buffer
const sliceBuf = Buffer.from(bytes).slice(0);
export const parsedSlice = JSON.parse(sliceBuf.toString('utf-8')); // reported-buffer
export const bufferUpperLabel = JSON.parse(Buffer.from(bytes).toString('UTF-8')); // reported-buffer
const localBuffer = Buffer.from(bytes);
export const localBufferDefault = JSON.parse(localBuffer.toString()); // reported-buffer
let reassignedBuf: Buffer;
reassignedBuf = Buffer.alloc(2);
export const parsedReassigned = JSON.parse(reassignedBuf.toString('utf8')); // reported-buffer
const decodedBufferText = Buffer.from(bytes).toString('utf8');
export const localDecodedBuffer = JSON.parse(decodedBufferText); // reported-buffer
let reassignedBufferText: string;
reassignedBufferText = Buffer.from(bytes).toString('utf8');
export const reassignedDecodedBuffer = JSON.parse(reassignedBufferText); // reported-buffer
const encLabel = 'UTF-8';
async function parseLabelBinding() {
  return JSON.parse((await readBody()).toString(encLabel)); // reported-buffer
}
async function parseAwaitedBody() {
  return JSON.parse((await readBody()).toString('utf8')); // reported-buffer
}

declare function parseSchema(value: unknown): unknown;
declare function readStatus(): number;
export const schemaWrapped = parseSchema(JSON.parse(new TextDecoder().decode(bytes))); // reported
const branchText = new TextDecoder().decode(bytes);
let conditionallyParsed: unknown;
if (readStatus() === 404) {
  conditionallyParsed = JSON.parse(branchText); // reported
}
export const conditionalParse = conditionallyParsed;
export const unknownAssertion = JSON.parse(new TextDecoder().decode(bytes)) as unknown; // reported

let cachedTextDecoder: TextDecoder | null = null;
export function parseCachedWrapper(message: ArrayBuffer): unknown {
  const text = (cachedTextDecoder ??= new TextDecoder()).decode(message);
  return JSON.parse(text); // reported
}

declare function useLegacyDecoder(): boolean;
let cachedNonFatalDecoder: TextDecoder | null = null;
if (useLegacyDecoder()) cachedNonFatalDecoder = new TextDecoder();
const cachedNonFatalText = (cachedNonFatalDecoder ??= new TextDecoder('utf-8', {
  fatal: true,
})).decode(bytes);
export const logicalAssignmentCachedNonFatal = JSON.parse(cachedNonFatalText); // reported

let cachedNonFatalOrDecoder: TextDecoder | null = new TextDecoder();
const cachedNonFatalOrText = (cachedNonFatalOrDecoder ||= new TextDecoder('utf-8', {
  fatal: true,
})).decode(bytes);
export const logicalAssignmentCachedOr = JSON.parse(cachedNonFatalOrText); // reported

declare function readWrapperBytes(): Uint8Array;
export const helperReturnedBytes = JSON.parse(new TextDecoder().decode(readWrapperBytes())); // reported

declare function chooseWrapperBranch(): boolean;
const conditionalDecodedText = chooseWrapperBranch()
  ? new TextDecoder().decode(bytes)
  : new TextDecoder().decode(bytes);
export const conditionalDecodedResult = JSON.parse(conditionalDecodedText); // reported

let statementCachedDecoder: TextDecoder | null = null;
statementCachedDecoder ??= new TextDecoder();
const statementCachedText = statementCachedDecoder.decode(bytes);
export const statementLogicalAssignment = JSON.parse(statementCachedText); // reported

declare function useLegacyDecoderAndNonFatal(): boolean;
let cachedAndNonFatalDecoder: TextDecoder | null = null;
if (useLegacyDecoderAndNonFatal()) {
  cachedAndNonFatalDecoder = new TextDecoder('utf-8', { fatal: true });
}
const cachedAndNonFatalText = (cachedAndNonFatalDecoder &&= new TextDecoder()).decode(bytes);
export const logicalAssignmentAndNonFatal = JSON.parse(cachedAndNonFatalText); // reported
