/** Length of one RPC authentication acceptance bucket, shared by verifiers and auth caches. */
export const UTS_RPC_AUTH_BUCKET_MS = 30_000;

/** The acceptance bucket containing `nowMs`. */
export function utsRpcAuthBucket(nowMs: number): number {
  return Math.floor(nowMs / UTS_RPC_AUTH_BUCKET_MS);
}

/** The exclusive end of the acceptance bucket containing `nowMs`. */
export function utsRpcAuthBucketEndMs(nowMs: number): number {
  return (utsRpcAuthBucket(nowMs) + 1) * UTS_RPC_AUTH_BUCKET_MS;
}
