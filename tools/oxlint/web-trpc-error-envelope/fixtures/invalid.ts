declare const error: {
  data?: { code?: string; message?: string; upstreamCode?: string; httpStatus?: number };
  shape?: { data?: { code?: string; httpStatus?: number } };
};
declare const stored: { error?: { data?: { code?: string } } };
declare const query: { error?: { data?: { message?: string; upstreamCode?: string } } };
declare const branchQuery: { error?: unknown };
type ErrorCast = { data?: { code?: string } } | null;

export const optionalCode = error?.data?.code; // reported
export const optionalMessage = error?.data?.message; // reported
export const optionalUpstreamCode = error?.data?.upstreamCode; // reported
export const optionalHttpStatus = error?.data?.httpStatus; // reported
export const nonOptional = error.data.message; // reported
export const computedField = error.data['code']; // reported
export const computedHttpStatus = error.data['httpStatus']; // reported
export const castReceiver = (error as { data?: { code?: string } } | null)?.data?.code; // reported
export const nonNullReceiver = error!.data?.message; // reported
export const castError = (error as Error).data?.upstreamCode; // reported
export const shapedCode = error.shape?.data?.code; // reported
export const nonOptionalShapedCode = error.shape.data.code; // reported
export const shapedHttpStatus = error.shape?.data?.httpStatus; // reported
export const nonOptionalShapedHttpStatus = error.shape.data.httpStatus; // reported
export const memberReceiver = query.error?.data?.code; // reported
export const nestedMemberReceiver = stored.error?.data?.code; // reported
export const castMemberReceiver = (branchQuery.error as ErrorCast)?.data?.code; // reported
export const computedMemberReceiver = query['error']?.data?.message; // reported
export function readFromParameter(err: { data?: { code?: string } }) {
  return err?.data?.code; // reported
}
