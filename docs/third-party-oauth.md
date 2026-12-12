# Third-party OAuth 2.1 guide

The canonical guide for external apps connecting to the Kilo AI Gateway with OAuth 2.1, PKCE,
Client ID Metadata Documents (CIMD), and the device code flow lives in the public Kilo docs:

- Public guide: <https://kilo.ai/docs/gateway/oauth>
- Source of truth: `Kilo-Org/kilocode` (`packages/kilo-docs/pages/gateway/oauth.md`)

UTS (`/.well-known/oauth-authorization-server`) advertises this URL in `service_documentation`
(RFC 8414), and the AI Gateway (`/.well-known/oauth-protected-resource`) advertises it in
`resource_documentation` (RFC 9728).
