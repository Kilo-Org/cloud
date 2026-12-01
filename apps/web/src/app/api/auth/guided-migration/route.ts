import { randomBytes } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { isSameOrigin } from '@/lib/auth/same-origin';
import {
  guidedCompletionCookie,
  guidedCompletionToken,
  guidedMigrationEnvironment,
  MOVE_ACCOUNT_PATH,
} from '@/lib/auth/guided-migration-config';
import {
  guidedAction,
  handleGuidedMigrationAction,
  type GuidedResult,
} from '@/lib/auth/guided-migration';

export async function POST(request: NextRequest) {
  const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
  const environment = guidedMigrationEnvironment();
  if (environment === null) return new Response(null, { status: 404, headers });
  if (!isSameOrigin(request)) return new Response(null, { status: 403, headers });
  let result: GuidedResult = { kind: 'failed' };
  const { name, options } = guidedCompletionCookie(environment);
  let discardReceipt = false;
  try {
    const form = await request.formData();
    const actionName = form.get('action');
    discardReceipt = actionName === 'claim';
    const action = guidedAction.safeParse({
      action: actionName,
      completionToken: discardReceipt
        ? guidedCompletionToken(request.cookies.get(name)?.value)
        : null,
      code: form.get('code'),
      selection: form.get('selection'),
    });
    if (action.success) result = await handleGuidedMigrationAction(action.data);
  } catch {
    // An unavailable authority or mail store cannot authorize the move.
  }
  if (result.kind === 'launch') {
    const launch = new URL(result.url);
    const nonce = randomBytes(16).toString('base64');
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Continue to sign-in</title>
      <form id="reconnect" method="post" action="${launch.href}">
        <input type="hidden" name="launch_token" value="${result.token}">
        <button type="submit">Continue to sign-in</button>
      </form><script nonce="${nonce}">document.getElementById('reconnect').requestSubmit()</script></html>`,
      {
        headers: {
          ...headers,
          'Content-Type': 'text/html; charset=utf-8',
          'Referrer-Policy': 'origin',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${launch.origin}; frame-ancestors 'none'; base-uri 'none'`,
        },
      }
    );
  }
  const location =
    result.kind === 'view'
      ? MOVE_ACCOUNT_PATH
      : `${MOVE_ACCOUNT_PATH}?${new URLSearchParams({ result: result.kind })}`;
  const response = new NextResponse(null, {
    status: 303,
    headers: { ...headers, Location: location },
  });
  if (discardReceipt) response.cookies.set(name, '', { ...options, maxAge: 0 });
  return response;
}
