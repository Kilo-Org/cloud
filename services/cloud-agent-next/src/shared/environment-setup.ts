import { z } from 'zod';

/**
 * The environment setup role a session serves. Set only by preflight: a client
 * can never bind a session to a setup run, and the wrapper reads it as
 * DO-private metadata.
 */
export const environmentSetupBindingSchema = z
  .object({
    runId: z.string().uuid(),
    environmentId: z.string().uuid(),
    role: z.enum(['setup', 'verification']),
  })
  .strict();

export type EnvironmentSetupBinding = z.infer<typeof environmentSetupBindingSchema>;
