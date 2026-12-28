/** Sandbox VMs reach the proxy's plain HTTP endpoints on this port. */
export declare const AWS_STACK_PROXY_VM_PORT: 3129;

/**
 * The stack proxy's fixed sandbox-facing address. CloudFormation sets `KILO_PROXY_ADDRESS` to it
 * and DHCP points sandbox DNS at it, so a sandbox can name the signature endpoint.
 */
export declare const AWS_STACK_PROXY_VM_ADDRESS: '10.84.0.10';
