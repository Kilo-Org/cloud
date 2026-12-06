import 'server-only';
import { STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE } from '@kilocode/sts-contracts';
import {
  StsTokenTimeoutError,
  stsServiceTokenWithin,
  stsTokenFailure,
} from '@kilocode/web-shared/lib/sts-service-tokens';

const ADMIT_MINT_WAIT_MS = 2_000;

/** A held token resolves from memory. A cold mint gets only part of the admission deadline. */
export async function caseAdmissionToken(): Promise<string | null> {
  try {
    return await stsServiceTokenWithin(
      'production',
      STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE,
      { timeoutMs: ADMIT_MINT_WAIT_MS }
    );
  } catch (error) {
    if (error instanceof StsTokenTimeoutError) {
      console.warn('[benchmark-case-admission] timed out waiting for the STS token');
    } else {
      console.warn('[benchmark-case-admission] no STS token', stsTokenFailure(error));
    }
    return null;
  }
}
