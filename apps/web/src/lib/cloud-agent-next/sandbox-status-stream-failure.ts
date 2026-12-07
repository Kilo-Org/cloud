import { z } from 'zod';
import { WEB_SOCKET_FAILURE_CODES } from './websocket-manager';

export const sandboxStatusStreamFailureSchema = z.strictObject({
  code: z.enum(WEB_SOCKET_FAILURE_CODES),
});

export type SandboxStatusStreamFailureCode = z.infer<
  typeof sandboxStatusStreamFailureSchema
>['code'];
