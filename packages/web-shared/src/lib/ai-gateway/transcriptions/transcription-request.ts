import { z } from 'zod';

export const TranscriptionInputAudioSchema = z.object({
  data: z.string().min(1),
  format: z.string().min(1),
});

export const TranscriptionRequestSchema = z
  .object({
    model: z.string().min(1),
    input_audio: TranscriptionInputAudioSchema,
    language: z.string().min(1).optional(),
    temperature: z.number().optional(),
    provider: z.record(z.string(), z.unknown()).optional(),
    safety_identifier: z.string().optional(),
    user: z.string().optional(),
  })
  .passthrough();

export type TranscriptionRequest = z.infer<typeof TranscriptionRequestSchema>;

export function buildUpstreamBody(body: TranscriptionRequest): Record<string, unknown> {
  const upstreamBody: Record<string, unknown> = { ...body };
  delete upstreamBody.models;
  delete upstreamBody.fallbacks;
  delete upstreamBody.plugins;
  delete upstreamBody.tools;
  delete upstreamBody.tool_choice;
  delete upstreamBody.web_search_options;
  return upstreamBody;
}
