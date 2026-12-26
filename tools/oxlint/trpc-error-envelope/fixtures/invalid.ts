declare const error: {
  data?: { code?: string; message?: string; httpStatus?: number };
  shape?: { data?: { code?: string; httpStatus?: number } };
};
declare const cause: { data?: { code?: string; clientError?: unknown } };
declare const stored: { error?: { data?: { code?: string } } };
declare const query: { error?: { data?: { message?: string } } };
type ErrorCast = { data?: { code?: string } } | null;

export const optionalCode = error?.data?.code; // reported
export const optionalMessage = error?.data?.message; // reported
export const nonOptional = error.data.httpStatus; // reported
export const wholeEnvelope = error.data; // reported
export const computedField = error['data']?.code; // reported
export const castReceiver = (error as { data?: { code?: string } } | null)?.data?.code; // reported
export const nonNullReceiver = error!.data?.message; // reported
export const shapedCode = error.shape?.data?.code; // reported
export const nonOptionalShapedCode = error.shape.data.httpStatus; // reported
export const causeEnvelope = cause.data; // reported
export const causeOptionalCode = cause?.data?.code; // reported
export const memberReceiver = query.error?.data?.code; // reported
export const nestedMemberReceiver = stored.error?.data?.code; // reported
export const castMemberReceiver = (query.error as ErrorCast)?.data?.code; // reported
export const computedMemberReceiver = query['error']?.data?.message; // reported
export function readFromParameter(err: { data?: { code?: string } }) {
  return err?.data?.code; // reported
}
export function parseWholeEnvelope(schema: { safeParse: (value: unknown) => unknown }) {
  return schema.safeParse(error.data); // reported
}
