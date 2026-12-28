export function localBrokerCallerKey(caller: string): string {
  return `synthetic-local-sts-broker-caller-key-${caller}`;
}

export const localDirectBrokerCallers: Readonly<Record<string, string>> = {
  'cloud-agent-next': 'cloud-agent-next',
  'cloud-agent-next-http': 'cloud-agent-next',
  'cloudflare-o11y': 'o11y',
};
