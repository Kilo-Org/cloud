import {
  createWorkerServiceTokens,
  type MintBinding,
  type ServiceTokens,
} from '@kilocode/service-token-client';
import {
  KiloClawAccessConsumeSchema,
  UTS_KILOCLAW_ACCESS_CONSUME_PATH,
  UTS_KILOCLAW_ACCESS_CONSUME_SCOPE,
} from '@kilocode/uts-contracts';
import type { KiloClawEnv } from '../types';

const clients = new WeakMap<MintBinding, ServiceTokens>();

export async function consumeGatewayTicket(env: KiloClawEnv, input: unknown) {
  const { GATEWAY_STS: sts, UTS_ACCESS_TICKETS: uts } = env;
  if (!sts || !uts) return 'unavailable';
  const parsed = KiloClawAccessConsumeSchema.safeParse(input);
  if (!parsed.success) return 'denied';
  let client = clients.get(sts);
  if (!client) {
    client = createWorkerServiceTokens(sts);
    clients.set(sts, client);
  }
  const token = await client.get({ audience: 'uts', scope: UTS_KILOCLAW_ACCESS_CONSUME_SCOPE });
  const response = await uts.fetch(
    new Request(`https://uts.internal${UTS_KILOCLAW_ACCESS_CONSUME_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(parsed.data),
      redirect: 'error',
    })
  );
  await response.body?.cancel();
  if (response.status === 204) return 'accepted';
  if (response.status === 404 || response.status === 400) return 'denied';
  return 'unavailable';
}
