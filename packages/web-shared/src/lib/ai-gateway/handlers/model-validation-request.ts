import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import {
  ModelValidationRequestSchema,
  type ModelValidationRequest,
} from './model-validation-contract';
import {
  CONTROL_BODY_LIMIT,
  readRequestJson,
} from '@kilocode/web-shared/lib/ai-gateway/bounded-request-body';

export { ModelValidationRequestSchema, type ModelValidationRequest };

type ModelValidationRequestErrorBody = {
  error: string;
  details?: ReturnType<typeof z.treeifyError<ModelValidationRequest>>;
};

export type ParsedModelValidationRequest =
  | { success: true; data: ModelValidationRequest }
  | { success: false; response: NextResponse<ModelValidationRequestErrorBody> };

export async function parseModelValidationRequest(
  request: NextRequest
): Promise<ParsedModelValidationRequest> {
  const body = await readRequestJson(request, CONTROL_BODY_LIMIT);
  if (!body.ok) {
    return {
      success: false,
      response:
        body.reason === 'too_large'
          ? NextResponse.json({ error: 'Request body too large' }, { status: 413 })
          : NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }),
    };
  }

  const result = ModelValidationRequestSchema.safeParse(body.value);
  if (!result.success) {
    return {
      success: false,
      response: NextResponse.json(
        { error: 'Invalid request body', details: z.treeifyError(result.error) },
        { status: 400 }
      ),
    };
  }

  return { success: true, data: result.data };
}
