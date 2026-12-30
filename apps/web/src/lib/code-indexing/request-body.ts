import 'server-only';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';

const bodyOrganizationIdSchema = z.uuid().nullable().optional();

export type CodeIndexingRequestBody =
  | { ok: true; body: unknown; organizationId: string | null }
  | { ok: false; response: NextResponse };

/**
 * Reads a code-indexing route's bounded JSON body and extracts the organization
 * scope used to bind a UTS token. Over-limit bodies answer 413 and absent or
 * malformed JSON answers 400 before authentication or handler invocation.
 */
export async function readCodeIndexingRequestBody(
  request: Request,
  maxBytes: number
): Promise<CodeIndexingRequestBody> {
  let body: unknown;
  try {
    body = await readBoundedJson(request, maxBytes);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Request body too large', message: 'Request body too large' },
        { status: 413 }
      ),
    };
  }
  if (body === undefined) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Invalid JSON body', message: 'Invalid JSON body' },
        { status: 400 }
      ),
    };
  }

  const organizationId = bodyOrganizationIdSchema.safeParse(
    typeof body === 'object' && body !== null && 'organizationId' in body
      ? body.organizationId
      : undefined
  );
  return {
    ok: true,
    body,
    organizationId: organizationId.success ? (organizationId.data ?? null) : null,
  };
}
