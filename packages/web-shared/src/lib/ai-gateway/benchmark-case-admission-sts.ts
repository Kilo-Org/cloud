import 'server-only';
import { waitUntil } from '@vercel/functions';
import { STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE } from '@kilocode/sts-contracts';
import { stsServiceToken, stsTokenFailure } from '@kilocode/web-shared/lib/sts-service-tokens';

const ADMIT_MINT_WAIT_MS = 2_000;

/** A held token resolves from memory. A cold mint gets only part of the admission deadline. */
export async function caseAdmissionToken(): Promise<string | null> {
  const expired = Promise.withResolvers<null>();
  const timer = setTimeout(() => expired.resolve(null), ADMIT_MINT_WAIT_MS);
  try {
    const mint = stsServiceToken('production', STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE);
    const token = await Promise.race([mint, expired.promise]);
    if (token === null) {
      waitUntil(mint.catch(() => undefined));
      console.warn('[benchmark-case-admission] timed out waiting for the STS token');
    }
    return token;
  } catch (error) {
    console.warn('[benchmark-case-admission] no STS token', stsTokenFailure(error));
    return null;
  } finally {
    clearTimeout(timer);
  }
}
