import { z } from 'zod';

export const TranscriptionInputAudioSchema = z.object({
  data: z.string().min(1),
  format: z.string().min(1),
});

export const TranscriptionRequestSchema = z.object({
  model: z.string().min(1),
  input_audio: TranscriptionInputAudioSchema,
  language: z.string().min(1).optional(),
  temperature: z.number().optional(),
  provider: z.record(z.string(), z.unknown()).optional(),
  safety_identifier: z.string().optional(),
  user: z.string().optional(),
});

export type TranscriptionRequest = z.infer<typeof TranscriptionRequestSchema>;

export function buildUpstreamBody(body: TranscriptionRequest): Record<string, unknown> {
  const upstream: Record<string, unknown> = {
    model: body.model,
    input_audio: { data: body.input_audio.data, format: body.input_audio.format },
  };
  if (body.language !== undefined) upstream.language = body.language;
  if (body.temperature !== undefined) upstream.temperature = body.temperature;
  if (body.provider !== undefined) upstream.provider = body.provider;
  if (body.safety_identifier !== undefined) upstream.safety_identifier = body.safety_identifier;
  if (body.user !== undefined) upstream.user = body.user;
  return upstream;
}
