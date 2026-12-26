declare const error: unknown;
declare class TRPCError extends Error {
  code: string;
}
declare class OtherError extends Error {
  code: string;
}
declare function trpcErrorResponse(error: unknown): Response | null;
declare function getHTTPStatusCodeFromError(error: TRPCError): number;

function handleTRPCError(error: unknown) {
  const response = trpcErrorResponse(error);
  if (response) return response;
  return new Response(null, { status: 500 });
}

function handleTrpcError(error: unknown) {
  if (error instanceof TRPCError) {
    return new Response(null, { status: getHTTPStatusCodeFromError(error) });
  }
  return null;
}

function singleCodeBranch(error: unknown) {
  if (!(error instanceof TRPCError)) throw error;
  const forbidden = error.code === 'FORBIDDEN';
  return new Response(null, { status: forbidden ? 403 : 503 });
}

function positiveSingleCode(error: unknown) {
  if (error instanceof TRPCError) {
    if (error.code === 'FORBIDDEN') return new Response(null, { status: 403 });
  }
  return null;
}

function delegatingSwitch(error: unknown) {
  if (error instanceof TRPCError) {
    switch (error.code) {
      case 'UNAUTHORIZED':
        return trpcErrorResponse(error);
      default:
        return trpcErrorResponse(error);
    }
  }
  return null;
}

function negativeGuardDelegating(error: unknown) {
  if (!(error instanceof TRPCError)) return null;
  if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') {
    return trpcErrorResponse(error);
  }
  return trpcErrorResponse(error);
}

function otherInstanceof(error: unknown) {
  if (error instanceof OtherError) {
    switch (error.code) {
      case 'UNAUTHORIZED':
        return new Response(null, { status: 401 });
      default:
        return null;
    }
  }
  return null;
}

function otherInstanceofComparison(error: unknown) {
  if (error instanceof OtherError) {
    if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') return null;
  }
  return null;
}

function unrelatedCodeProperty(error: TRPCError, input: { code: string }) {
  if (input.code === 'UNAUTHORIZED' || input.code === 'FORBIDDEN') return null;
  return null;
}

export { handleTRPCError, handleTrpcError };
