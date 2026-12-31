export function localBrokerCallerKey(
  caller: string,
  secret: string = process.env.KILO_DEV_BROKER_KEY_SECRET ?? ''
): string {
  return secret === ''
    ? `synthetic-local-sts-broker-caller-key-${caller}`
    : `synthetic-local-sts-broker-caller-key-${caller}-${secret}`;
}

export const localDirectBrokerCallers: Readonly<Record<string, string>> = {
  'cloud-agent-next': 'cloud-agent-next',
  'cloud-agent-next-http': 'cloud-agent-next',
  'cloudflare-o11y': 'o11y',
};
