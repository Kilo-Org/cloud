import {
  INTERNAL_READ_PROXY_PATHS,
  InternalReadProxyBillingAwsCostRequestSchema,
  InternalReadProxyBillingAxiomIngestRequestSchema,
  InternalReadProxyBillingCloudflareUsageRequestSchema,
  InternalReadProxyBillingVercelChargesRequestSchema,
  type InternalReadProxyOperation,
} from '@kilocode/sts-contracts';
import type { ProxyRoute, ProxyRouteDefinition } from '../routes';
import { sha256Hex } from '../token-ledger';
import {
  readRequiredProxySecret,
  readRequiredProxySecrets,
  utf8ByteLength,
} from '../upstream';
import { executeAwsCostExplorer } from './aws';
import { executeAxiomIngestBilling } from './axiom';
import { executeCloudflareBilling } from './cloudflare';
import { executeVercelBillingCharges } from './vercel';

type BillingOperation = InternalReadProxyOperation<'billing'>;

async function billingAuditMetadata(
  operation: BillingOperation,
  target: string,
  body: Record<string, unknown>
) {
  const serialized = JSON.stringify({ operation, ...body });
  return {
    requestSha256: await sha256Hex(serialized),
    requestLength: utf8ByteLength(serialized),
    requestPreview: serialized.slice(0, 512),
    target,
  };
}

export function billingRoutes(
  defineRoute: <Body>(route: ProxyRouteDefinition<'billing', Body>) => ProxyRoute
): [string, ProxyRoute][] {
  return [
    [
      INTERNAL_READ_PROXY_PATHS.billingCloudflareUsage,
      defineRoute({
        service: 'billing',
        operation: 'cloudflare.usage',
        bodySchema: InternalReadProxyBillingCloudflareUsageRequestSchema,
        invalidBodyMessage: 'invalid Cloudflare billing usage body',
        buildAuditMetadata: body =>
          billingAuditMetadata('cloudflare.usage', `cloudflare.${body.kind}`, body),
        async connect(env, deps, body, waitUntil) {
          const secret = await readRequiredProxySecret(env, 'IRP_CF_BILLING_READ_TOKEN', {
            waitUntil,
          });
          if (!secret.ok) return secret.refusal;
          const fetchImpl = deps.fetch ?? fetch;
          return ({ hardDeadlineMs }) =>
            executeCloudflareBilling({ fetchImpl, token: secret.value, body, hardDeadlineMs });
        },
      }),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.billingVercelCharges,
      defineRoute({
        service: 'billing',
        operation: 'vercel.charges',
        bodySchema: InternalReadProxyBillingVercelChargesRequestSchema,
        invalidBodyMessage: 'invalid Vercel billing charges body',
        buildAuditMetadata: body => billingAuditMetadata('vercel.charges', 'vercel.charges', body),
        async connect(env, deps, body, waitUntil) {
          const secret = await readRequiredProxySecret(env, 'IRP_VERCEL_BILLING_TOKEN', {
            waitUntil,
          });
          if (!secret.ok) return secret.refusal;
          const fetchImpl = deps.fetch ?? fetch;
          return ({ hardDeadlineMs }) =>
            executeVercelBillingCharges({ fetchImpl, token: secret.value, body, hardDeadlineMs });
        },
      }),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.billingAwsCost,
      defineRoute({
        service: 'billing',
        operation: 'aws.cost',
        bodySchema: InternalReadProxyBillingAwsCostRequestSchema,
        invalidBodyMessage: 'invalid AWS cost explorer body',
        buildAuditMetadata: body => billingAuditMetadata('aws.cost', `aws.${body.groupBy}`, body),
        async connect(env, deps, body, waitUntil) {
          const [accessKey, secretKey] = await readRequiredProxySecrets(
            env,
            ['IRP_AWS_COST_ACCESS_KEY_ID', 'IRP_AWS_COST_SECRET_ACCESS_KEY'],
            { waitUntil }
          );
          if (accessKey === undefined || !accessKey.ok) {
            return accessKey?.refusal ?? { status: 'not_configured' };
          }
          if (secretKey === undefined || !secretKey.ok) {
            return secretKey?.refusal ?? { status: 'not_configured' };
          }
          const fetchImpl = deps.fetch ?? fetch;
          return ({ hardDeadlineMs }) =>
            executeAwsCostExplorer({
              fetchImpl,
              accessKeyId: accessKey.value,
              secretAccessKey: secretKey.value,
              body,
              hardDeadlineMs,
            });
        },
      }),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.billingAxiomIngest,
      defineRoute({
        service: 'billing',
        operation: 'axiom.ingest',
        bodySchema: InternalReadProxyBillingAxiomIngestRequestSchema,
        invalidBodyMessage: 'invalid Axiom ingest billing body',
        buildAuditMetadata: body => billingAuditMetadata('axiom.ingest', 'axiom.ingest', body),
        async connect(env, deps, body, waitUntil) {
          const dedicated = await readRequiredProxySecret(env, 'IRP_AXIOM_AUDIT_READ_TOKEN', {
            waitUntil,
          });
          let token: string;
          if (dedicated.ok) {
            token = dedicated.value;
          } else if (dedicated.refusal.status === 'not_configured') {
            const fallback = await readRequiredProxySecret(env, 'IRP_AXIOM_QUERY_TOKEN', {
              waitUntil,
            });
            if (!fallback.ok) return fallback.refusal;
            token = fallback.value;
          } else {
            return dedicated.refusal;
          }
          const fetchImpl = deps.fetch ?? fetch;
          return ({ hardDeadlineMs }) =>
            executeAxiomIngestBilling({ fetchImpl, token, body, hardDeadlineMs });
        },
      }),
    ],
  ];
}
