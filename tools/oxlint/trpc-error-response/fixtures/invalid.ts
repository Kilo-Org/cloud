declare const error: unknown;
declare class TRPCError extends Error {
  code: string;
}
declare function trpcErrorResponse(error: unknown): Response | null;
declare function getHTTPStatusCodeFromError(error: TRPCError): number;

// reported
function handleTRPCError(error: unknown) {
  if (error instanceof TRPCError) {
    return new Response(null, { status: error.code === 'UNAUTHORIZED' ? 401 : 500 });
  }
  return new Response(null, { status: 500 });
}

// reported
const handleTrpcError = (error: unknown) => {
  return new Response(null, { status: 500 });
};

function positiveSwitch(error: unknown) {
  if (error instanceof TRPCError) {
    // reported
    switch (error.code) {
      case 'UNAUTHORIZED':
        return new Response(null, { status: 401 });
      default:
        return new Response(null, { status: 500 });
    }
  }
  return null;
}

function positiveComparisons(error: unknown) {
  if (error instanceof TRPCError) {
    // reported
    if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') {
      return new Response(null, { status: 403 });
    }
  }
  return null;
}

function negativeGuardSwitch(error: unknown) {
  if (!(error instanceof TRPCError)) throw error;
  // reported
  switch (error.code) {
    case 'NOT_FOUND':
      return null;
    default:
      throw error;
  }
}

function negativeGuardComparisons(error: unknown) {
  if (!(error instanceof TRPCError)) return null;
  // reported
  if (error.code === 'UNAUTHORIZED') return new Response(null, { status: 401 });
  if (error.code === 'NOT_FOUND') return new Response(null, { status: 404 });
  return new Response(null, { status: 500 });
}

export { handleTRPCError, handleTrpcError };
