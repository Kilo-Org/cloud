import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { resolveAuditEnvironment } from './env';
import { errorName } from './relay/error-name';
import type { SequenceHole } from './relay/holes';
import { pageSlack } from './relay/slack';
import { AUDIT_RELAY_SECRET_NAMES, secretsFor, type SecretsEnv } from './secrets';

export const HOLE_RUNBOOK =
  'https://github.com/Kilo-Org/cloud/blob/main/services/audit-relay/README.md#on-call-runbook-gap';
export const PAGE_DEADLINE_MS = 5_000;

/** A missing sequence is not replay authorization. Keep the page metadata-only. */
export async function pageArchiveHole(
  env: SecretsEnv,
  stream: string,
  hole: SequenceHole,
  ctx?: SecretsExecutionContext,
  unconfirmed = false
): Promise<boolean> {
  const firstSeen = new Date(hole.firstSeenAtMs).toISOString();
  const status = unconfirmed
    ? 'observed missing for at least 24 hours — unconfirmed (recheck incomplete)'
    : 'missing from the archive for at least 24 hours';
  const text = `audit stream ${stream}: seq ${hole.fromSeq}..${hole.toSeq} ${status} (first seen ${firstSeen}) — next: preserve retained copies and open an incident with the producer and audit-relay owners. Check queue and archive metadata only; do not replay, rewrite, delete or disclose retained bytes. — runbook: ${HOLE_RUNBOOK}`;
  const controller = new AbortController();
  const { promise, resolve } = Promise.withResolvers<false>();
  const timer = setTimeout(() => {
    controller.abort();
    resolve(false);
  }, PAGE_DEADLINE_MS);
  const send = async () => {
    try {
      const secret =
        resolveAuditEnvironment(env.AUDIT_ENVIRONMENT) === 'production'
          ? AUDIT_RELAY_SECRET_NAMES.productionSlackWebhookPage
          : AUDIT_RELAY_SECRET_NAMES.localSlackWebhookPage;
      const webhook = await secretsFor(env).get(secret, ctx);
      if (controller.signal.aborted) return false;
      return await pageSlack(webhook, text, fetch, { signal: controller.signal });
    } catch (error) {
      console.error(JSON.stringify({ event: 'audit_relay.page_failed', error: errorName(error) }));
      return false;
    }
  };
  try {
    return await Promise.race([send(), promise]);
  } finally {
    clearTimeout(timer);
  }
}
