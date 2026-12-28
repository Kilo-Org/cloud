/** A fixture read answered with the tRPC http link's success envelope. */
export function fixtureResponse(data: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** A read failure in the shape the tRPC http link raises as its error. */
export function fixtureErrorResponse(args: {
  path: string;
  message: string;
  code: string;
  httpStatus: number;
}): Response {
  const body = JSON.stringify({
    error: {
      message: args.message,
      code: -32603,
      data: { code: args.code, httpStatus: args.httpStatus, path: args.path, stack: '' },
    },
  });
  return new Response(body, {
    status: args.httpStatus,
    headers: { 'content-type': 'application/json' },
  });
}
