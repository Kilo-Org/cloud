/**
 * The wire format is shared with the stack proxy, which must recognize the sandbox-facing alias
 * before it asks this Worker for an admission decision. The validators live in worker-utils so
 * both sides use one parser.
 */
export * from '@kilocode/worker-utils/control-plane-credential';
