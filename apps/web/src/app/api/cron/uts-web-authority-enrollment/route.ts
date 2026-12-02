import { z } from 'zod';
import { AuthorityEnrollmentSubjectSchema } from '@kilocode/uts-contracts';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  confirmWebEnrollment,
  enrollWebAuthority,
  webAuthorityEnrollmentCohort,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-enrollment';

const requestSchema = z.strictObject({
  subject: AuthorityEnrollmentSubjectSchema,
  kind: z.enum(['bootstrap', 'checkpoint']),
});
const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: Request) {
  const cohort = webAuthorityEnrollmentCohort();
  if (!cohort) return new Response(null, { status: 404, headers: noStore });
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return new Response(null, { status: 401, headers: noStore });
  }
  const input = requestSchema.safeParse(await request.json().catch(() => null));
  if (!input.success || !cohort.subjects.includes(input.data.subject)) {
    return new Response(null, { status: 400, headers: noStore });
  }
  try {
    const result = await enrollWebAuthority({
      ...input.data,
      epoch: cohort.epoch,
      signal: request.signal,
      confirm: confirmWebEnrollment,
    });
    return new Response(null, { status: result ? 204 : 409, headers: noStore });
  } catch {
    return new Response(null, { status: 503, headers: noStore });
  }
}
