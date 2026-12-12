/**
 * Parses `RELAY_STS_ENVIRONMENTS`. Production only: `development` names the loopback issuer, which
 * a deployed relay must never trust.
 */
export function parseRelayEnvironments(raw: string): Array<'production'> {
  const values = raw
    .split(',')
    .map(value => value.trim())
    .filter(value => value !== '');
  if (values.length === 0) throw new Error('RELAY_STS_ENVIRONMENTS must name an environment');
  for (const value of values) {
    if (value !== 'production') {
      throw new Error(`RELAY_STS_ENVIRONMENTS: unsupported environment ${JSON.stringify(value)}`);
    }
  }
  return ['production'];
}
