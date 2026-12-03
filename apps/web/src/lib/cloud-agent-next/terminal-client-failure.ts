import { z } from 'zod';

export const terminalClientFailureSchema = z.strictObject({
  code: z.enum([
    'ghostty_load_failed',
    'protocol_unsupported',
    'protocol_replay_timeout',
    'checkpoint_decode_failed',
  ]),
});

export type TerminalClientFailureCode = z.infer<typeof terminalClientFailureSchema>['code'];
