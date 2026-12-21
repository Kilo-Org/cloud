/**
 * The interactive user credential's SSO facts, which the organization's live policy decides.
 * `tokenOrganizationId` is the payer the credential binds, passed only when it binds one.
 * `ssoOrganizationId` is the WorkOS organization the token signed through (`sso_org`), absent on
 * a token minted before that provenance was recorded.
 *
 * Declared in its own module with no imports: a verifier that only decides access reads it, and
 * loading the bearer's whole chain for one type would drag its Next.js runtime in.
 */
export type GatewayInteractiveSso =
  | {
      kind?: 'interactive';
      amr: readonly string[] | undefined;
      tokenOrganizationId?: string | null;
      ssoOrganizationId?: string;
    }
  | {
      kind: 'pat';
      tokenOrganizationId: string | null;
      ssoOrganizationId: string | null;
    };
