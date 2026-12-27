/**
 * Canonical MCP form-elicitation input-request wire contract shared by MRTR OTP
 * elicitation and Tasks pending-question elicitation.
 */

export type FormElicitationInputRequest = {
  method: 'elicitation/create';
  params: {
    mode: 'form';
    message: string;
    requestedSchema: {
      type: 'object';
      properties: Record<string, unknown>;
      required: string[];
    };
  };
};

export type FormElicitationInputRequests = Record<string, FormElicitationInputRequest>;

/** Build a single MCP form-elicitation input request. */
export function buildFormElicitationInputRequest(options: {
  message: string;
  properties: Record<string, unknown>;
  required: string[];
}): FormElicitationInputRequest {
  return {
    method: 'elicitation/create',
    params: {
      mode: 'form',
      message: options.message,
      requestedSchema: {
        type: 'object',
        properties: options.properties,
        required: options.required,
      },
    },
  };
}
