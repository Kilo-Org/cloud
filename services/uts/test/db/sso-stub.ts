import type {
  OrgRoleSchema,
  SsoEnforcement,
  UtsOrgsListResponse,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { UtsOrgsListRequestSchema, UtsSsoResolveRequestSchema } from '@kilocode/uts-contracts';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { Env } from '../../src/env';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';
import {
  type AuthorityPorts,
  type OrgAuthorityAnswer,
  resolveOrgAuthority,
} from '../../src/sso-authority/ports';

/**
 * The organization authority as Web answers it, held in memory. The identity store keeps no
 * organization mirror: `sso_connections`, `sso_domains`, `org_sso_policies`, `org_memberships`
 * and the 2PC hold tables are gone, so a test seeds this fixture exactly as Web holds the rows and
 * passes it where the deployed service passes its `web:uts-sso.resolve` and `web:uts-orgs.list`
 * STS ports. A required policy serves a verified domain, a connection serves the organization
 * whose policy names it, and an optional organization serves only by id or connection.
 */

type OrgRole = z.output<typeof OrgRoleSchema>;
export type { OrgRole };

export type SsoConnectionSeed = {
  workosConnectionId: string;
  workosOrganizationId?: string | null;
  status?: 'active' | 'inactive';
  selectedSsoActivation?: string;
};

export type SsoConnection = SsoConnectionSeed & {
  workosOrganizationId: string | null;
  status: 'active' | 'inactive';
  selectedSsoActivation: string;
};

type Organization = {
  name: string | null;
  enforcement: SsoEnforcement;
  connections: Map<string, SsoConnection>;
  domains: Map<string, 'pending' | 'verified'>;
};

const organizationName = (id: string) => `Organization ${id.slice(0, 8)}`;

/** Web's organization authority, memberships, connections and domains held in this process. */
export class AuthorityFixture {
  readonly #organizations = new Map<string, Organization>();
  readonly #memberships = new Map<string, Map<string, OrgRole>>();

  /** An organization with the SSO policy a test seeds; `off` until it names one. */
  organization(orgId: string): this {
    this.#org(orgId);
    return this;
  }

  /** The organization's SSO enforcement, as Web's policy row holds it. */
  policy(orgId: string, enforcement: SsoEnforcement): this {
    this.#org(orgId).enforcement = enforcement;
    return this;
  }

  /** The organization's display name, where Web does not derive one from the id. */
  name(orgId: string, name: string): this {
    this.#org(orgId).name = name;
    return this;
  }

  /** A WorkOS connection serving the organization, as Web mirrors it from WorkOS. */
  connection(orgId: string, seed: SsoConnectionSeed): SsoConnection {
    const organization = this.#org(orgId);
    const connection: SsoConnection = {
      workosConnectionId: seed.workosConnectionId,
      workosOrganizationId: seed.workosOrganizationId ?? null,
      status: seed.status ?? 'active',
      selectedSsoActivation: seed.selectedSsoActivation ?? randomUUID(),
    };
    organization.connections.set(connection.workosConnectionId, connection);
    return connection;
  }

  /** The one active connection the organization serves, for a session's stored SSO proof. */
  connectionOf(orgId: string): SsoConnection {
    const [connection] = this.#activeConnections(orgId);
    if (connection === undefined)
      throw new Error(`the fixture holds no active connection for ${orgId}`);
    return connection;
  }

  /** A connection's status as Web stores it; an inactive connection serves nothing. */
  connectionStatus(workosConnectionId: string, status: 'active' | 'inactive'): this {
    const connection = this.#connection(workosConnectionId);
    if (connection === undefined) throw new Error(`the fixture holds no ${workosConnectionId}`);
    if (connection.status !== status) {
      connection.status = status;
      connection.selectedSsoActivation = randomUUID();
    }
    return this;
  }

  /**
   * A re-bound WorkOS connection: the organization's one connection now carries the new id, keeps
   * its WorkOS organization and status, and takes a new activation marker as a changed connection
   * does.
   */
  replaceConnection(orgId: string, workosConnectionId: string): this {
    const [previous] = this.#activeConnections(orgId);
    if (previous === undefined) throw new Error(`the fixture holds no connection for ${orgId}`);
    const organization = this.#org(orgId);
    organization.connections.delete(previous.workosConnectionId);
    organization.connections.set(workosConnectionId, {
      ...previous,
      workosConnectionId,
      selectedSsoActivation: randomUUID(),
    });
    return this;
  }

  /** The organization's connection no longer serves it, as WorkOS reports an uninstall. */
  disconnect(orgId: string): this {
    this.#org(orgId).connections.clear();
    return this;
  }

  /** The organization's domains no longer resolve its policy. */
  unverifyDomains(orgId: string): this {
    this.#org(orgId).domains.clear();
    return this;
  }

  /** The connection's WorkOS organization id, as WorkOS answers it after a re-bind. */
  workosOrganization(workosConnectionId: string, workosOrganizationId: string): this {
    const connection = this.#connection(workosConnectionId);
    if (connection === undefined) throw new Error(`the fixture holds no ${workosConnectionId}`);
    if (connection.workosOrganizationId !== workosOrganizationId) {
      connection.workosOrganizationId = workosOrganizationId;
      connection.selectedSsoActivation = randomUUID();
    }
    return this;
  }

  /** Every connection of the organization now answers this WorkOS organization. */
  organizationAuthority(orgId: string, workosOrganizationId: string): this {
    for (const connection of this.#org(orgId).connections.values()) {
      if (connection.workosOrganizationId === workosOrganizationId) continue;
      connection.workosOrganizationId = workosOrganizationId;
      connection.selectedSsoActivation = randomUUID();
    }
    return this;
  }

  /** The organization's verified domain, as WorkOS proves it. */
  domain(orgId: string, domain: string, status: 'pending' | 'verified' = 'verified'): this {
    this.#org(orgId).domains.set(domain.toLowerCase(), status);
    return this;
  }

  /** An active membership with its role, as Web's organization row holds it. */
  member(accountId: string, orgId: string, role: OrgRole = 'member'): this {
    this.#org(orgId);
    const memberships = this.#membershipsOf(accountId);
    memberships.set(orgId, role);
    return this;
  }

  /** The membership's role after a change; the account must already be a member. */
  role(accountId: string, orgId: string, role: OrgRole): this {
    return this.member(accountId, orgId, role);
  }

  /** A removed membership: the account no longer acts in the organization. */
  removeMember(accountId: string, orgId: string): this {
    this.#memberships.get(accountId)?.delete(orgId);
    return this;
  }

  /** Every membership in the organization ends, as Web's removal of its last member would. */
  removeOrganizationMembers(orgId: string): this {
    for (const memberships of this.#memberships.values()) memberships.delete(orgId);
    return this;
  }

  /** Every membership the account holds leaves, as a deleted Web user's rows do. */
  forgetMember(accountId: string): this {
    this.#memberships.delete(accountId);
    return this;
  }

  /** Every membership the account holds, as Web's list answers it. */
  membershipsOf(accountId: string): { orgId: string; role: OrgRole }[] {
    return [...(this.#memberships.get(accountId) ?? [])].map(([orgId, role]) => ({ orgId, role }));
  }

  /** The role the account holds in the organization, or null when it holds none. */
  roleOf(accountId: string, orgId: string): OrgRole | null {
    return this.#memberships.get(accountId)?.get(orgId) ?? null;
  }

  /** The SSO authority, as the deployed service's STS port answers it. */
  readonly sso: SsoAuthority = async input => this.#resolve(input);

  /** The organization directory, as the deployed service's STS port answers it. */
  readonly orgs: OrgsDirectory = async input => this.#directory(input);

  /** The ports one authority read needs. */
  get ports(): AuthorityPorts {
    return { orgs: this.orgs, sso: this.sso };
  }

  /** One account's authority in one organization, as a store step reads it before its work. */
  async orgAuthority(accountId: string, orgId: string | null): Promise<OrgAuthorityAnswer | null> {
    return orgId === null ? null : await resolveOrgAuthority(this.ports, accountId, orgId);
  }

  /**
   * The STS binding and Web stand-in a route test passes where the deployed service reads its live
   * authority over HTTP: each question resolves from this fixture, and the token mint is a fixed
   * answer. The caller installs `standIn` over `globalThis.fetch` for its test.
   */
  sts(): { binding: NonNullable<Env['STS']>; standIn: typeof fetch } {
    const binding: NonNullable<Env['STS']> = {
      getBundle: async () => ({ status: 'denied', reason: 'unknown_workload' }),
      mintTokens: async () => ({
        status: 'ok',
        tokens: [
          {
            status: 'issued',
            audience: 'web',
            scope: 'web:uts-sso.resolve',
            token: 'fixture-sts-token',
            jti: 'fixture-sts-jti',
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
          },
        ],
      }),
    };
    const standIn = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const body = UtsSsoResolveRequestSchema.or(UtsOrgsListRequestSchema).parse(
        JSON.parse(typeof init?.body === 'string' ? init.body : 'null')
      );
      if ('kind' in body) {
        const answer = await this.#resolve(body);
        // Web answers the opt-in version header for every ok authority; the fixture answers its
        // state as of this call, so no stored operation is newer.
        return Response.json(
          answer.outcome === 'ok'
            ? { ...answer, organization_authority_version: Number.MAX_SAFE_INTEGER }
            : answer
        );
      }
      // The fixture answers its state as of this call, so no stored operation is newer.
      return Response.json({
        ...(await this.#directory(body)),
        authority_version: Number.MAX_SAFE_INTEGER,
      });
    };
    return { binding, standIn: standIn as typeof fetch };
  }

  #org(orgId: string): Organization {
    const id = orgId.toLowerCase();
    let organization = this.#organizations.get(id);
    if (organization === undefined) {
      organization = {
        name: null,
        enforcement: 'off',
        connections: new Map(),
        domains: new Map(),
      };
      this.#organizations.set(id, organization);
    }
    return organization;
  }

  #membershipsOf(accountId: string): Map<string, OrgRole> {
    let memberships = this.#memberships.get(accountId);
    if (memberships === undefined) {
      memberships = new Map();
      this.#memberships.set(accountId, memberships);
    }
    return memberships;
  }

  #activeConnections(orgId: string): SsoConnection[] {
    return [...this.#org(orgId).connections.values()]
      .filter(connection => connection.status === 'active')
      .sort((left, right) => left.workosConnectionId.localeCompare(right.workosConnectionId));
  }

  #connection(workosConnectionId: string): SsoConnection | undefined {
    for (const organization of this.#organizations.values()) {
      const connection = organization.connections.get(workosConnectionId);
      if (connection !== undefined) return connection;
    }
    return undefined;
  }

  #organizationOfConnection(workosConnectionId: string): string | undefined {
    for (const [orgId, organization] of this.#organizations) {
      if (organization.connections.has(workosConnectionId)) return orgId;
    }
    return undefined;
  }

  async #authorityOfOrganization(appOrganizationId: string): Promise<UtsSsoResolveResponse> {
    const orgId = appOrganizationId.toLowerCase();
    const organization = this.#organizations.get(orgId);
    const enforcement = organization?.enforcement ?? 'off';
    const connections = this.#activeConnections(orgId);
    if (connections.length === 0)
      return enforcement === 'required'
        ? { outcome: 'misconfigured', reason: 'workos_organization_missing' }
        : { outcome: 'not_found' };
    if (connections.length > 1) return { outcome: 'misconfigured', reason: 'multiple_connections' };
    const [connection] = connections;
    if (connection.workosOrganizationId === null)
      return { outcome: 'misconfigured', reason: 'workos_organization_missing' };
    return {
      outcome: 'ok',
      appOrganizationId: orgId,
      orgName: organization?.name ?? organizationName(orgId),
      workosOrganizationId: connection.workosOrganizationId,
      workosConnectionIds: [connection.workosConnectionId],
      workosConnectionId: connection.workosConnectionId,
      verifiedDomains: [...(organization?.domains ?? [])]
        .filter(([, status]) => status === 'verified')
        .map(([domain]) => domain)
        .sort(),
      enforcement: enforcement === 'required' ? 'required' : 'optional',
    };
  }

  async #resolve(input: UtsSsoResolveRequest): Promise<UtsSsoResolveResponse> {
    if (input.kind === 'organization')
      return await this.#authorityOfOrganization(input.appOrganizationId);
    if (input.kind === 'domain') {
      const domain = input.domain.toLowerCase();
      const holders = [...this.#organizations].filter(
        ([, organization]) => organization.domains.get(domain) === 'verified'
      );
      if (holders.length === 0) return { outcome: 'not_found' };
      if (holders.length > 1) return { outcome: 'misconfigured', reason: 'ambiguous_domain' };
      const [orgId, organization] = holders[0];
      if (organization.enforcement !== 'required') return { outcome: 'not_found' };
      return await this.#authorityOfOrganization(orgId);
    }
    const orgId = this.#organizationOfConnection(input.workosConnectionId);
    if (orgId === undefined) return { outcome: 'not_found' };
    const authority = await this.#authorityOfOrganization(orgId);
    if (authority.outcome !== 'ok') return authority;
    return authority.workosConnectionIds.includes(input.workosConnectionId) &&
      authority.verifiedDomains.length > 0
      ? authority
      : { outcome: 'misconfigured', reason: 'connection_organization_mismatch' };
  }

  async #directory(input: {
    appUserId: string;
    appOrganizationId?: string;
  }): Promise<UtsOrgsListResponse> {
    const memberships = [...(this.#memberships.get(input.appUserId) ?? [])]
      .filter(
        ([orgId]) => input.appOrganizationId === undefined || orgId === input.appOrganizationId
      )
      .sort(([left], [right]) => left.localeCompare(right));
    return {
      outcome: 'ok',
      organizations: memberships.map(([orgId, role]) => ({
        id: orgId,
        name: this.#organizations.get(orgId)?.name ?? organizationName(orgId),
        role,
        ssoEnforcement: this.#organizations.get(orgId)?.enforcement ?? 'off',
      })),
    } satisfies UtsOrgsListResponse;
  }
}

/** An authority that cannot tell: every path that gates on it refuses. */
export const unavailableSsoAuthority: SsoAuthority = async () => ({ outcome: 'retry' });

/** An organization directory that cannot tell: every path that gates on it refuses. */
export const unavailableOrgsDirectory: OrgsDirectory = async () => ({ outcome: 'retry' });

/** Ports that know nothing, for a test whose store steps never read an organization. */
export const unavailableAuthorityPorts: AuthorityPorts = {
  orgs: unavailableOrgsDirectory,
  sso: unavailableSsoAuthority,
};

/** An authority that knows no organization. */
export const absentSsoAuthority: SsoAuthority = async () => ({ outcome: 'not_found' });
