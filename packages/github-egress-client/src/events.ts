/**
 * Structured log event names shared by the GitHub egress service, its client, and its deployment
 * verification. This module is a zero-dependency leaf so Node-native scripts can import it too.
 */
export const GITHUB_EGRESS_EVENT_PREFIX = 'github_egress_';
export const GITHUB_EGRESS_REQUEST_EVENT = `${GITHUB_EGRESS_EVENT_PREFIX}request`;
export const GITHUB_EGRESS_DENIED_EVENT = `${GITHUB_EGRESS_EVENT_PREFIX}denied`;
export const GITHUB_EGRESS_CLIENT_FAILED_EVENT = `${GITHUB_EGRESS_EVENT_PREFIX}client_failed`;
