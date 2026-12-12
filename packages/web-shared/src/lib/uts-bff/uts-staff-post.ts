import 'server-only';
import { UTS_ENDPOINTS, UTS_STAFF_AUTHORIZATION_HEADER } from '@kilocode/uts-contracts';

/** One staff operation needs less than a second; this bounds a hung issuer. */
const CALL_TIMEOUT_MS = 8_000;

export type UtsStaffPostOutcome =
  | { kind: 'response'; response: Response }
  | { kind: 'mint_failed' }
  | { kind: 'transport_failed' };

/**
 * One operator POST carrying both credentials UTS requires: the `web` workload's STS service
 * token in `Authorization`, and the approving operator's own UTS staff token in
 * `X-Uts-Staff-Authorization`.
 * The two credential readers and the transport failure handling stay identical across operator
 * routes; each route keeps its own request/answer contracts.
 */
export async function postUtsStaffRequest(input: {
  issuer?: string;
  path: string;
  staffAccessToken: string;
  body: unknown;
  mintServiceToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}): Promise<UtsStaffPostOutcome> {
  const fetchImpl = input.fetchImpl ?? fetch;
  let serviceToken: string;
  try {
    serviceToken = await input.mintServiceToken();
  } catch {
    return { kind: 'mint_failed' };
  }
  try {
    const base = input.issuer ?? UTS_ENDPOINTS.production.issuer;
    const response = await fetchImpl(`${base}${input.path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${serviceToken}`,
        [UTS_STAFF_AUTHORIZATION_HEADER]: `Bearer ${input.staffAccessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(input.body),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    return { kind: 'response', response };
  } catch {
    return { kind: 'transport_failed' };
  }
}
