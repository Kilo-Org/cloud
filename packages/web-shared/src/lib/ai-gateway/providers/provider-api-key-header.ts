export type ProviderApiKeyFormat = 'bearer' | 'raw';

/** Validate before a transport can throw an error containing the credential. */
export function providerApiKeyHeaderValue(apiKey: string, format: ProviderApiKeyFormat): string {
  if (/[^\t\x20-\x7e\x80-\xff]/.test(apiKey)) {
    throw new Error('Invalid provider credential header');
  }
  return format === 'bearer' ? `Bearer ${apiKey}` : apiKey;
}
