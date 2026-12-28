/**
 * The picker's non-empty value for the account itself. An empty value counts as absent in a form
 * read (RFC 6749 section 3.1), which would fall back to the request's organization hint; a form
 * submission therefore names the personal choice explicitly.
 */
export const PERSONAL_ORG_VALUE = 'personal';

/** The submitted Service Account selection that asks to create a new Service Account. */
export const SERVICE_ACCOUNT_CREATE_VALUE = '__create__';
