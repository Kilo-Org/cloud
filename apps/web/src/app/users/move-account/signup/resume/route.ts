import type { NextRequest } from 'next/server';
import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginRequest,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  readBrowserAuthority,
  readBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { readEnrollmentState } from '@/lib/auth/guided-enrollment';
import { guidedIssuerForm } from '@/lib/auth/guided-issuer-form';
import {
  guidedFlowIdSchema,
  guidedLegacyIntent,
  guidedMigrationEnvironment,
  guidedResumeUrl,
} from '@/lib/auth/guided-migration-config';
import {
  legacyBrowserFactsSchema,
  pendingLegacyBrowserProof,
} from '@/lib/auth/legacy-browser-attempt';
import { isSameOriginNavigation } from '@/lib/auth/same-origin';

/**
 * Hands a completed enrollment back to the issuer flow it came from: a same-origin navigation of
 * the browser that holds the enrollment receipt posts that receipt's resume token to the issuer.
 */
export async function GET(request: NextRequest) {
  const environment = guidedMigrationEnvironment();
  const setup = browserSessionSetup();
  if (environment === null || setup === null) return browserSessionResponse({ status: 404 });
  if (
    request.headers.has('authorization') ||
    !isAppOriginRequest(setup, request, new URL(request.url)) ||
    !isSameOriginNavigation(request)
  ) {
    return browserSessionResponse({ status: 403 });
  }
  const query = request.nextUrl.searchParams;
  const [flow, extraFlow] = query.getAll('flow');
  const [attempt, extraAttempt] = query.getAll('attempt');
  if (
    !guidedFlowIdSchema.safeParse(flow).success ||
    !attempt ||
    extraFlow !== undefined ||
    extraAttempt !== undefined
  ) {
    return browserSessionResponse({ status: 400 });
  }
  const cookie = request.headers.get('cookie');
  const secure = setup.appOrigin.startsWith('https:');
  try {
    const selected = await readBrowserAuthority(cookie, secure);
    if (selected.kind === 'unavailable') return browserSessionResponse({ status: 503 });
    if (selected.kind !== 'initial') return browserSessionResponse({ status: 409 });
    const { authority } = selected;
    const receipt = pendingLegacyBrowserProof(cookie, secure, authority.generation, attempt);
    if (!receipt) return browserSessionResponse({ status: 409 });
    const proof = await readBrowserContinuation(receipt, 'legacy_sign_in');
    if (
      proof?.binding_hash !== authority.binding_hash ||
      proof.generation !== authority.generation
    ) {
      return browserSessionResponse({ status: 409 });
    }
    const facts = legacyBrowserFactsSchema.safeParse(proof.facts).data;
    const intent = guidedLegacyIntent(facts?.returnPath);
    const enrolled = readEnrollmentState(proof);
    if (
      facts?.guidedProof !== true ||
      intent?.kind !== 'enroll' ||
      intent.flow !== flow ||
      !enrolled
    ) {
      return browserSessionResponse({ status: 409 });
    }
    return guidedIssuerForm(new URL(guidedResumeUrl(environment)), {
      flow_id: flow,
      intent_id: attempt,
      resume_token: enrolled.resumeToken,
    });
  } catch {
    return browserSessionResponse({ status: 503 });
  }
}
