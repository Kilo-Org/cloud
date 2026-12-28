# ChatGPT reservation cutover

Kilo reserves a ChatGPT identity when it is unlinked or its account is deleted.
Deletion reserves it when access is disabled and again when the account is
erased, so requests that an older worker already disabled are covered. No
schedule needs to be suspended before promotion.

Identities that were unlinked or erased before the cutover, by an older worker
still finishing during it, or by an older version during a rollback, have no reservation and cannot be recovered. They can
be used on any account until they are linked and unlinked again.

An older deletion worker does not clear `kilo_user_id` when it erases an
account. After a rollback, and once the older worker has stopped, clear the
references it left:

```sql
UPDATE public.blocked_openai_identities AS b
SET kilo_user_id = NULL
FROM public.kilocode_users AS u
WHERE u.id = b.kilo_user_id AND u.blocked_reason LIKE 'soft-deleted%';
```

Keep the existing `USER_DELETION_AUDIT_HMAC_KEY`. Replacing it would make
previous reservations invisible to signup and linking. Without the key,
unlinking a ChatGPT account and deleting an account that has one linked fail and
can be retried.
