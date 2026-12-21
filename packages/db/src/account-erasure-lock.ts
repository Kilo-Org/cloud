/**
 * The advisory lock key that account erasure holds exclusively. Writers that must not outlive an
 * erasure take the same key shared. Keep the key unchanged so instances on different versions
 * share the lock during a deploy.
 */
export const ACCOUNT_ERASURE_LOCK_KEY = 'auto_routing_usage_hourly_erasure';
