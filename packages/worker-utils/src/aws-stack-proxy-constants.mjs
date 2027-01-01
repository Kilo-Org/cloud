/** Sandbox VMs reach the proxy's plain HTTP endpoints on this port. */
export const AWS_STACK_PROXY_VM_PORT = 3129;

/**
 * The stack proxy's fixed sandbox-facing address. CloudFormation sets `KILO_PROXY_ADDRESS` to it
 * and DHCP points sandbox DNS at it, so a sandbox can name the signature endpoint.
 */
export const AWS_STACK_PROXY_VM_ADDRESS = '10.84.0.10';

/** The stack proxy's release-health path on the Worker. */
export const AWS_STACK_PROXY_RELEASE_HEALTH_PATH = '/internal/aws-stack-proxy/health';

/** The release workflow's OIDC audience for the stack proxy's release-health route. */
export const AWS_STACK_PROXY_RELEASE_HEALTH_AUDIENCE = 'byoc-proxy-health';

/** The Worker's per-installation stack-proxy WebSocket link path. */
export function awsStackProxyLinkPath(installationId) {
  return `/aws-stack-proxy/${installationId}/link`;
}

/** The Hono route pattern matching every installation's stack-proxy link. */
export const AWS_STACK_PROXY_LINK_ROUTE_PATH = awsStackProxyLinkPath(':installationId');
