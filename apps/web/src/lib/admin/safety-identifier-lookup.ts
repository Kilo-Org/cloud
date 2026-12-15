import { isIP } from 'node:net';
import { eq, or } from 'drizzle-orm';
import { anonymous_safety_identifiers, http_ip, kilocode_users } from '@kilocode/db';
import { db } from '@kilocode/web-shared/lib/drizzle';

function identifierColumns(table: typeof kilocode_users | typeof anonymous_safety_identifiers) {
  return {
    openRouterUpstream: table.openrouter_upstream_safety_identifier,
    openRouterDownstream: table.openrouter_downstream_safety_identifier,
    vercelDownstream: table.vercel_downstream_safety_identifier,
  };
}

function matches(columns: ReturnType<typeof identifierColumns>, value: string) {
  return or(...Object.values(columns).map(column => eq(column, value)));
}

export async function lookupSafetyIdentifier(value: string) {
  // An IP identifies the anonymous hash input, not the owner of a registered account.
  const byIp = isIP(value) !== 0;
  const account = identifierColumns(kilocode_users);
  const anonymous = identifierColumns(anonymous_safety_identifiers);
  const [users, ips] = await Promise.all([
    byIp
      ? []
      : db
          .select({ id: kilocode_users.id, email: kilocode_users.google_user_email, ...account })
          .from(kilocode_users)
          .where(matches(account, value)),
    db
      .select({ ip: http_ip.http_ip, ...anonymous })
      .from(anonymous_safety_identifiers)
      .innerJoin(http_ip, eq(http_ip.http_ip_id, anonymous_safety_identifiers.http_ip_id))
      .where(byIp ? eq(http_ip.http_ip, value) : matches(anonymous, value)),
  ]);
  return [
    ...users.map(user => ({ kind: 'user' as const, ...user })),
    ...ips.map(ip => ({ kind: 'anonymous' as const, ...ip })),
  ];
}
