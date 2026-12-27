/**
 * Canonical Kilo-owned model namespace prefixes and custom-router model ID prefixes.
 *
 * Leaf module: imports nothing so it can be re-exported from the
 * `@kilocode/app-shared/organizations/model-access` entrypoint without cycles.
 */

/**
 * Public-id namespace prefixes for Kilo-owned models. These are reserved and
 * must not be claimed by custom upstreams.
 *
 * The names look swapped but are intentional: Kilo Code (the extension) selects
 * Kilo-hosted models under `kilo/`, while KiloClaw selects them under
 * `kilocode/`. `kilo-auto/` contains virtual routing models.
 */
export const KILOCODE_KILO_PROVIDER_PREFIX = 'kilo/';
export const KILOCLAW_KILO_PROVIDER_PREFIX = 'kilocode/';

/** The namespace reserved for models the platform routes itself. */
export const KILO_AUTO_MODEL_NAMESPACE_PREFIX = 'kilo-auto/';

/** Latest-model aliases are `~`-prefixed model ids whose target moves. */
export const LATEST_ALIAS_PREFIX = '~';

/**
 * Canonical Auto-model tier ids and display names. The gateway catalog, the
 * organization auto id, and client-side translation metadata derive from this
 * table so a tier id only ever changes here.
 */
export const KILO_AUTO_MODEL_TIERS = {
  frontier: { id: `${KILO_AUTO_MODEL_NAMESPACE_PREFIX}frontier`, name: 'Auto Frontier' },
  balanced: { id: `${KILO_AUTO_MODEL_NAMESPACE_PREFIX}balanced`, name: 'Auto Balanced' },
  efficient: { id: `${KILO_AUTO_MODEL_NAMESPACE_PREFIX}efficient`, name: 'Auto Efficient' },
  free: { id: `${KILO_AUTO_MODEL_NAMESPACE_PREFIX}free`, name: 'Auto Free' },
  small: { id: `${KILO_AUTO_MODEL_NAMESPACE_PREFIX}small`, name: 'Auto Small' },
  organization: { id: `${KILO_AUTO_MODEL_NAMESPACE_PREFIX}org`, name: 'Organization Auto' },
} as const;

/** Alias kept for the web-shared model utilities export. */
export const KILO_AUTO_MODEL_PREFIX = KILO_AUTO_MODEL_NAMESPACE_PREFIX;

/**
 * Exact reserved-prefix order used by `CustomLlmPublicIdSchema` validation messages.
 * Mirrors the Kilo-owned namespaces above.
 */
export const RESERVED_CUSTOM_LLM_PUBLIC_ID_PREFIXES = [
  KILOCODE_KILO_PROVIDER_PREFIX,
  KILO_AUTO_MODEL_NAMESPACE_PREFIX,
  KILOCLAW_KILO_PROVIDER_PREFIX,
] as const;

// ADR 0005: docs/adr/0005-custom-auto-routers.md
export const RESERVED_USER_CUSTOM_ROUTER_SLUG = 'org';
export const CUSTOM_ROUTER_MODEL_PREFIX = `${KILO_AUTO_MODEL_NAMESPACE_PREFIX}custom/`;
export const ORG_CUSTOM_ROUTER_MODEL_PREFIX = `${CUSTOM_ROUTER_MODEL_PREFIX}${RESERVED_USER_CUSTOM_ROUTER_SLUG}/`;
