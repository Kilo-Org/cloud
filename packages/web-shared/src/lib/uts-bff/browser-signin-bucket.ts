/**
 * The per-browser sign-in bucket: a sticky random number 0-99 that decides the percentage stages of
 * the UTS browser sign-in ramp. It is minted by the proxy on the sign-in pages, before the user is
 * known, and every later request reads it back. Keeping it free of `server-only` and `node:crypto`
 * lets the proxy and the server modules share one parser.
 *
 * The bucket is not an authority: at `percent < 100` a forged value only keeps the browser on the
 * NextAuth sign-in longer, and at `complete` the bucket is ignored.
 */
export const SIGNIN_BUCKET_COOKIE = 'kilo-signin-bucket';

/** The request header the proxy sets beside the cookie, so the first visit already renders. */
export const SIGNIN_BUCKET_HEADER = 'x-signin-bucket';

export const SIGNIN_BUCKET_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

const BUCKET_COUNT = 100;

/** A bucket value `0`-`99`, or null when it is absent or malformed. */
export function parseSignInBucket(value: string | null | undefined): number | null {
  if (value === null || value === undefined || !/^(?:0|[1-9][0-9]?)$/.test(value)) return null;
  return Number(value) < BUCKET_COUNT ? Number(value) : null;
}

function cookieValue(header: string | null, name: string): string | null {
  if (header === null) return null;
  for (const pair of header.split(';')) {
    const separator = pair.indexOf('=');
    if (separator !== -1 && pair.slice(0, separator).trim() === name) {
      return pair.slice(separator + 1).trim();
    }
  }
  return null;
}

/**
 * The browser's bucket: the proxy's request header first (the first sign-in page render), then
 * the cookie every other request carries.
 */
export function readSignInBucket(
  cookieHeader: string | null,
  bucketHeader: string | null = null
): number | null {
  return (
    parseSignInBucket(bucketHeader) ??
    parseSignInBucket(cookieValue(cookieHeader, SIGNIN_BUCKET_COOKIE))
  );
}

/** One minted bucket, uniform over 0-99: rejection sampling above 199 keeps the modulo exact. */
export function mintSignInBucket(): string {
  const buffer = new Uint8Array(1);
  for (;;) {
    crypto.getRandomValues(buffer);
    const byte = buffer[0];
    if (byte !== undefined && byte < 200) return String(byte % BUCKET_COUNT);
  }
}

/** Whether the browser falls in a percentage cohort: a missing bucket is never in it. */
export function isInSignInCohort(bucket: number | null, percent: number): boolean {
  return bucket !== null && bucket < percent;
}
