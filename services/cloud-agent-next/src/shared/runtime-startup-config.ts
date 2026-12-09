import { z } from 'zod';

/** Every Cloud Agent allocation downloads the one published Kilo v2 runtime. */
export const runtimeStartupConfigSchema = z
  .object({
    mode: z.literal('downloaded'),
    image: z.literal('runtime-free'),
  })
  .strict();
export type RuntimeStartupConfig = z.infer<typeof runtimeStartupConfigSchema>;
