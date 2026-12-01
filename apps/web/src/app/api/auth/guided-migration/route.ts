import { NextResponse } from 'next/server';
import { isSameOrigin } from '@/lib/auth/same-origin';
import { guidedMigrationEnvironment, MOVE_ACCOUNT_PATH } from '@/lib/auth/guided-migration-config';
import {
  guidedAction,
  handleGuidedMigrationAction,
  type GuidedResult,
} from '@/lib/auth/guided-migration';

export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
  if (guidedMigrationEnvironment() === null) return new Response(null, { status: 404, headers });
  if (!isSameOrigin(request)) return new Response(null, { status: 403, headers });
  let result: GuidedResult = { kind: 'failed' };
  try {
    const form = await request.formData();
    const action = guidedAction.safeParse({
      action: form.get('action'),
      code: form.get('code'),
      selection: form.get('selection'),
    });
    if (action.success) result = await handleGuidedMigrationAction(action.data);
  } catch {
    // An unavailable authority or mail store cannot authorize the move.
  }
  if (request.headers.get('accept') === 'application/json')
    return NextResponse.json(result, { headers });
  const target = new URL(MOVE_ACCOUNT_PATH, request.url);
  if (result.kind !== 'view')
    target.searchParams.set('result', result.kind === 'launch' ? 'failed' : result.kind);
  return NextResponse.redirect(target, { status: 303, headers });
}
