/** Sandbox VMs reach the proxy's plain HTTP endpoints on this port. */
export declare const AWS_STACK_PROXY_VM_PORT: 3129;

/**
 * The stack proxy's fixed sandbox-facing address. CloudFormation sets `KILO_PROXY_ADDRESS` to it
 * and DHCP points sandbox DNS at it, so a sandbox can name the signature endpoint.
 */
export declare const AWS_STACK_PROXY_VM_ADDRESS: '10.84.0.10';
/** Worker route the release workflow calls to verify the rollout reached every target. */
export declare const AWS_STACK_PROXY_RELEASE_HEALTH_PATH: '/internal/aws-stack-proxy/health';
/** Prefix of the Worker's WebSocket link route; the installation id sits between prefix and suffix. */
export declare const AWS_STACK_PROXY_LINK_PATH_PREFIX: '/aws-stack-proxy/';
/** Suffix of the Worker's WebSocket link route. */
export declare const AWS_STACK_PROXY_LINK_PATH_SUFFIX: '/link';
/** OIDC audience the release workflow mints its health-check token for. */
export declare const AWS_STACK_PROXY_RELEASE_HEALTH_OIDC_AUDIENCE: 'byoc-proxy-health';
/** A proxy without a renewal for this long drops every grant, so a lost link fails closed. */
export declare const AWS_STACK_PROXY_FRESHNESS_MS: 30_000;
