import { createHash, randomBytes } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import {
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  serviceAccountEmail,
  serviceAccountUserId,
} from '../../uts-contracts/src/bot-identities';

export const PROVIDER_HASH_PREFIX = 'd20250815';
export const OPENROUTER_HASH_TAG = 'henk is a boss';
export const VERCEL_HASH_TAG = 'vercel';

export function generateProviderSafetyHash(payload: string, tag: string): string {
  return createHash('sha256')
    .update(PROVIDER_HASH_PREFIX + tag + payload)
    .digest('base64');
}

export function generateOpenRouterDownstreamSafetyIdentifier(userId: string): string {
  return generateProviderSafetyHash(userId, OPENROUTER_HASH_TAG);
}

export function generateVercelDownstreamSafetyIdentifier(userId: string): string {
  return generateProviderSafetyHash(userId, VERCEL_HASH_TAG);
}

export function generateOpenRouterUpstreamSafetyIdentifier(
  userId: string,
  orgId: string | null | undefined = process.env.OPENROUTER_ORG_ID || ''
): string | null {
  if (!orgId) {
    console.error(
      '[generateOpenRouterUpstreamSafetyIdentifier] OPENROUTER_ORG_ID is not set, please set it in .env.local'
    );
    return null;
  }
  const userHash = generateOpenRouterDownstreamSafetyIdentifier(userId);
  // OpenRouter combines organization, user, and safety_identifier with hyphens for its identifier.
  // applyTrackingIds sends the same downstream hash for both request fields, requiring both copies.
  return createHash('sha256')
    .update(orgId + '-' + userHash + '-' + userHash)
    .digest('hex');
}

export function serviceAccountMutationLockName(organizationId: string): string {
  return `org_service_accounts:${organizationId.toLowerCase()}`;
}

export function serviceAccountMutationLockSql(organizationId: string): SQL {
  return sql`SELECT pg_advisory_xact_lock(hashtextextended(${serviceAccountMutationLockName(organizationId)}, 0))`;
}

export const SERVICE_ACCOUNT_MUTATION_LOCK_RAW_SQL =
  'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

export const lockLiveOrganizationForServiceAccountMutationSql = `SELECT id::text AS id
FROM organizations
WHERE id = $1::uuid
  AND deleted_at IS NULL
FOR SHARE`;

export interface ServiceAccountProvisionInput {
  id: string;
  organizationId: string;
  name: string;
  description?: string | null;
  createdByUserId?: string | null;
  openRouterOrgId?: string | null;
}

export function buildServiceAccountProvisionRows(input: ServiceAccountProvisionInput) {
  const kiloUserId = serviceAccountUserId(input.id);
  const email = serviceAccountEmail(input.id);
  return {
    kiloUserId,
    user: {
      id: kiloUserId,
      google_user_email: email,
      normalized_email: email,
      email_domain: SERVICE_ACCOUNT_EMAIL_DOMAIN,
      google_user_name: input.name,
      google_user_image_url: '',
      stripe_customer_id: `bot_stripe_${kiloUserId}`,
      api_token_pepper: randomBytes(32).toString('hex'),
      is_bot: true,
      openrouter_upstream_safety_identifier: generateOpenRouterUpstreamSafetyIdentifier(
        kiloUserId,
        input.openRouterOrgId
      ),
      openrouter_downstream_safety_identifier:
        generateOpenRouterDownstreamSafetyIdentifier(kiloUserId),
      vercel_downstream_safety_identifier: generateVercelDownstreamSafetyIdentifier(kiloUserId),
    },
    membership: {
      organization_id: input.organizationId,
      kilo_user_id: kiloUserId,
      role: 'member' as const,
    },
    serviceAccount: {
      id: input.id,
      organization_id: input.organizationId,
      kilo_user_id: kiloUserId,
      name: input.name,
      description: input.description ?? null,
      status: 'active' as const,
      created_by_user_id: input.createdByUserId ?? null,
    },
  };
}

const KILOCODE_USER_PROVISION_COLUMNS = [
  'id',
  'google_user_email',
  'normalized_email',
  'email_domain',
  'google_user_name',
  'google_user_image_url',
  'stripe_customer_id',
  'api_token_pepper',
  'is_bot',
  'openrouter_upstream_safety_identifier',
  'openrouter_downstream_safety_identifier',
  'vercel_downstream_safety_identifier',
] as const;

function parameterizedInsert<T extends object>(
  table: string,
  columns: readonly (keyof T & string)[],
  values: T,
  suffix = ''
): { sql: string; params: unknown[] } {
  return {
    sql: `INSERT INTO ${table} (${columns.join(', ')})
VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})${suffix}`,
    params: columns.map(column => values[column]),
  };
}

export function provisionServiceAccountSql(input: ServiceAccountProvisionInput): {
  kiloUserId: string;
  statements: Array<{ sql: string; params: unknown[] }>;
} {
  const rows = buildServiceAccountProvisionRows(input);
  return {
    kiloUserId: rows.kiloUserId,
    statements: [
      parameterizedInsert('kilocode_users', KILOCODE_USER_PROVISION_COLUMNS, rows.user),
      parameterizedInsert(
        'organization_memberships',
        ['organization_id', 'kilo_user_id', 'role'],
        rows.membership,
        ' ON CONFLICT DO NOTHING'
      ),
      parameterizedInsert(
        'organization_service_accounts',
        [
          'id',
          'organization_id',
          'kilo_user_id',
          'name',
          'description',
          'status',
          'created_by_user_id',
        ],
        rows.serviceAccount
      ),
    ],
  };
}
