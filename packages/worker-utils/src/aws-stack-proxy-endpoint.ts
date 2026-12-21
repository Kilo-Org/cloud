/**
 * The stack proxy's fixed sandbox-facing address and port. Kept dependency-free so the VM launch
 * loader can import the same constants that the Worker and CloudFormation template rely on.
 */

/** Sandbox VMs reach the proxy's plain HTTP endpoints (`/ca.pem`, `/launch`, `/stopped`, `/git-sign`) on this port. */
export const AWS_STACK_PROXY_VM_PORT = 3129;
/**
 * The stack proxy's fixed sandbox-facing address. CloudFormation sets `KILO_PROXY_ADDRESS` to it
 * and DHCP points sandbox DNS at it, so a sandbox can name the signature endpoint.
 */
export const AWS_STACK_PROXY_VM_ADDRESS = '10.84.0.10';
