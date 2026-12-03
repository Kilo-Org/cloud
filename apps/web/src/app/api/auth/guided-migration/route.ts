import { guidedIssuerForm } from '@/lib/auth/guided-issuer-form';
import { type NextRequest, NextResponse } from 'next/server';
import { isSameOrigin } from '@/lib/auth/same-origin';
import {
  guidedCompletionCookie,
  guidedCompletionToken,
  guidedFlowIdSchema,
  guidedMigrationEnvironment,
  guidedResumeUrl,
  MOVE_ACCOUNT_PATH,
} from '@/lib/auth/guided-migration-config';
import {
  guidedAction,
  handleGuidedMigrationAction,
  type GuidedResult,
} from '@/lib/auth/guided-migration';
import { carryGuidedWebSignIn } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';

export async function POST(request: NextRequest) {
  const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
  const environment = guidedMigrationEnvironment();
  if (environment === null) return new Response(null, { status: 404, headers });
  if (!isSameOrigin(request)) return new Response(null, { status: 403, headers });
  const flowValues = request.nextUrl.searchParams.getAll('flow');
  const flowId = guidedFlowIdSchema.safeParse(flowValues[0]).data;
  if (flowValues.length > 0 && (!flowId || flowValues.length > 1))
    return new Response(null, { status: 400, headers });
  let result: GuidedResult = { kind: 'failed' };
  const { name, options } = guidedCompletionCookie(environment, flowId);
  let discardReceipt = false;
  try {
    const form = await request.formData();
    const actionName = form.get('action');
    const assertion = form.get('assertion');
    discardReceipt = actionName === 'claim' || actionName === 'retry';
    const action = guidedAction.safeParse({
      action: actionName,
      completionToken: discardReceipt
        ? (guidedCompletionToken(request.cookies.get(name)?.value) ?? undefined)
        : undefined,
      code: form.get('code'),
      selection: form.get('selection'),
      challengeId: form.get('challengeId'),
      assertion:
        actionName === 'passkey-verify' &&
        typeof assertion === 'string' &&
        assertion.length <= 16384
          ? JSON.parse(assertion)
          : undefined,
    });
    if (action.success) result = await handleGuidedMigrationAction(action.data, flowId);
    if (result.kind === 'resume' && result.webSignIn) {
      // The resumed Web authorization may finish only as the proved account. Without that exact
      // binding the resume does not proceed: it could otherwise finish as any account.
      const carried = await carryGuidedWebSignIn(
        request.headers.get('cookie'),
        NEXTAUTH_URL.startsWith('https://'),
        result.webSignIn.state,
        result.webSignIn.owner
      );
      if (carried !== 'carried')
        result = { kind: carried === 'unavailable' ? 'settling' : 'failed' };
    }
  } catch {
    result = { kind: 'settling' };
  }
  if (result.kind === 'passkey-options')
    return NextResponse.json(
      { challengeId: result.challengeId, options: result.options },
      { headers }
    );
  if (result.kind === 'launch' || result.kind === 'resume') {
    const launch = new URL(result.kind === 'launch' ? result.url : guidedResumeUrl(environment));
    const fields =
      result.kind === 'launch'
        ? { launch_token: result.token, ...(flowId ? { flow_id: flowId } : {}) }
        : { intent_id: result.intentId, resume_token: result.token, flow_id: flowId };
    return guidedIssuerForm(launch, fields);
  }
  const params = new URLSearchParams();
  if (flowId) params.set('flow', flowId);
  if (result.kind !== 'view') params.set('result', result.kind);
  const location = params.size === 0 ? MOVE_ACCOUNT_PATH : `${MOVE_ACCOUNT_PATH}?${params}`;
  const response = new NextResponse(null, {
    status: 303,
    headers: { ...headers, Location: location },
  });
  if (discardReceipt && result.kind !== 'settling')
    response.cookies.set(name, '', { ...options, maxAge: 0 });
  return response;
}
