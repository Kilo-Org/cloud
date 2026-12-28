/** Length of one RPC authentication acceptance bucket, shared by verifiers and auth caches. */
export const UTS_RPC_AUTH_BUCKET_MS = 30_000;

/** The acceptance bucket offsets relative to the verifier's current bucket. */
export const UTS_RPC_AUTH_BUCKET_OFFSETS = [0, -1, 1] as const;

/** The shared v2 RPC proof envelope: `v2.` followed by 64 base64url characters. */
export const UTS_RPC_AUTH_V2_PROOF_REGEX = /^v2\.[A-Za-z0-9_-]{64}$/;

/** The acceptance bucket containing `nowMs`. */
export function utsRpcAuthBucket(nowMs: number): number {
  return Math.floor(nowMs / UTS_RPC_AUTH_BUCKET_MS);
}

/** The exclusive end of the acceptance bucket containing `nowMs`. */
export function utsRpcAuthBucketEndMs(nowMs: number): number {
  return (utsRpcAuthBucket(nowMs) + 1) * UTS_RPC_AUTH_BUCKET_MS;
}
