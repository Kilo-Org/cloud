/** Sandbox VMs reach the proxy's plain HTTP endpoints on this port. */
export declare const AWS_STACK_PROXY_VM_PORT: 3129;

/**
 * The stack proxy's fixed sandbox-facing address. CloudFormation sets `KILO_PROXY_ADDRESS` to it
 * and DHCP points sandbox DNS at it, so a sandbox can name the signature endpoint.
 */
export declare const AWS_STACK_PROXY_VM_ADDRESS: '10.84.0.10';

/** The stack proxy's release-health path on the Worker. */
export declare const AWS_STACK_PROXY_RELEASE_HEALTH_PATH: '/internal/aws-stack-proxy/health';

/** The release workflow's OIDC audience for the stack proxy's release-health route. */
export declare const AWS_STACK_PROXY_RELEASE_HEALTH_AUDIENCE: 'byoc-proxy-health';

/** The Worker's per-installation stack-proxy WebSocket link path. */
export declare function awsStackProxyLinkPath(installationId: string): string;

/** The Hono route pattern matching every installation's stack-proxy link. */
export declare const AWS_STACK_PROXY_LINK_ROUTE_PATH: '/aws-stack-proxy/:installationId/link';
