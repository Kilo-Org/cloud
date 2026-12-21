export type KiloEncryptOrganizationSettings = { kilo_encrypt?: boolean | null } | null | undefined;

/**
 * Whether Kilo admins granted the organization the AI Guardrails feature (`settings.kilo_encrypt`).
 * Off unless explicitly enabled.
 */
export function isKiloEncryptEnabled(settings: KiloEncryptOrganizationSettings): boolean {
  return settings?.kilo_encrypt === true;
}

/**
 * The Enkrypt input detectors admins can configure, in the order the guardrail page shows them.
 * Policy violation detection was configurable too; its support was removed, but may be re-added in
 * the future.
 */
export const ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS = ['injection_attack', 'pii'] as const;

/** The selectable Enkrypt PII groups, in the order the guardrail page shows them. */
export const ENKRYPT_PII_GROUPS = [
  'api_key',
  'credentials',
  'personal_info',
  'contact_info',
] as const;
