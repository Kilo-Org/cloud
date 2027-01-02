import { z } from 'zod';

export const storedMemorySchema = z
  .object({
    createdAt: z.number(),
    id: z.string(),
    note: z.string().optional(),
    pageTitle: z.string(),
    pageUrl: z.string(),
    text: z.string(),
    truncated: z.boolean().optional(),
  })
  .strip();

export const findStoredMemoryByText = (
  value: unknown,
  text: string
): z.infer<typeof storedMemorySchema> | undefined => {
  const memories = z.array(z.unknown()).safeParse(value);
  if (!memories.success) {
    return undefined;
  }

  return memories.data
    .map(entry => storedMemorySchema.safeParse(entry))
    .find(entry => entry.success && entry.data.text === text)?.data;
};

/** List/delete labels use the first 40 chars of note-or-text. */
export const memoryListPreview = (text: string): string =>
  text.trim().replaceAll(/\s+/g, ' ').slice(0, 40);
