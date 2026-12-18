# ChatGPT reservation cutover

Use this check when switching from a deletion worker that does not reserve
ChatGPT identities to one that does, including after a rollback. The old worker
replaces the account's prior block reason at preflight. After that point the
deletion marker alone cannot distinguish an abuse block from ordinary deletion.

This check covers only in-flight requests with a live provider link. It cannot
detect or recover links already erased by the old worker, including deletions
that finish during a rollback or while waiting for the worker to stop.

1. Suspend the `process-user-deletions` schedule before promotion. Wait for
   existing invocations to finish and their 65-second task leases to expire.
   Leave new requests pending so the new worker can inspect their original state.
2. Run this read-only check against the primary while the old worker is idle:

   ```sql
   SELECT count(*) AS unresolved_chatgpt_deletions
   FROM public.user_deletion_requests AS r
   WHERE r.status IN ('in_progress', 'finalizing')
     AND r.anonymized_at IS NULL
     AND EXISTS (
       SELECT 1 FROM public.user_auth_provider AS p
       WHERE p.kilo_user_id = r.user_id AND p.provider = 'openai'
     );
   ```

3. If the count is zero, promote the new worker and resume the schedule.
   Otherwise, stop the cutover and have the deletion operator review the
   affected requests before erasure. Do not infer a prior block from the
   deletion marker or a missing reservation: an administrator may have released it.

Use the existing `USER_DELETION_AUDIT_HMAC_KEY` for the cutover. Replacing it
would make previous reservations invisible to signup and linking.
