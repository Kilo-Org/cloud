# ChatGPT reservation cutover

Kilo reserves a ChatGPT identity when it is unlinked or its account is deleted.
Deletion reserves it when access is disabled and again when the account is
erased, so requests that an older worker already disabled are covered. No
schedule needs to be suspended before promotion.

Identities that were unlinked or erased before the cutover, or by an older
version during a rollback, have no reservation and cannot be recovered. They can
be used on any account until they are linked and unlinked again.

Keep the existing `USER_DELETION_AUDIT_HMAC_KEY`. Replacing it would make
previous reservations invisible to signup and linking. Without the key,
unlinking a ChatGPT account and deleting an account that has one linked fail and
can be retried.
