import { z } from 'zod';
import type { AgentToolName } from './agent-conversation';
import { KILO_BROWSER_TOOL_PREFIX, toKiloBrowserToolName } from './browser-tool-contract';
import type { KiloBrowserToolName } from './browser-tool-contract';

const isKiloBrowserToolName = (name: string): name is KiloBrowserToolName =>
  name.startsWith(`${KILO_BROWSER_TOOL_PREFIX}browser_`);

const screenshotToolName = toKiloBrowserToolName('browser_take_screenshot');
if (!isKiloBrowserToolName(screenshotToolName)) {
  throw new Error(`Unexpected screenshot tool name: ${screenshotToolName}`);
}
export const SCREENSHOT_TOOL_NAME: KiloBrowserToolName = screenshotToolName;

export const viewportScreenshotMediaTypeSchema = z.enum(['image/jpeg', 'image/png', 'image/webp']);

export const viewportScreenshotResultSchema = z.looseObject({
  dataUrl: z.string().refine(value => /^data:image\/(?:jpeg|png|webp);base64,/u.test(value)),
  mediaType: viewportScreenshotMediaTypeSchema,
  text: z.string().optional(),
});

export type ViewportScreenshotResult = z.infer<typeof viewportScreenshotResultSchema>;

export const persistedScreenshotStubSchema = z
  .looseObject({
    mediaType: viewportScreenshotMediaTypeSchema,
    note: z.string(),
  })
  .refine(value => !('dataUrl' in value));

export type PersistedScreenshotStub = z.infer<typeof persistedScreenshotStubSchema>;

export const isViewportScreenshotValue = (value: unknown): value is ViewportScreenshotResult =>
  viewportScreenshotResultSchema.safeParse(value).success;

export const isPersistedScreenshotStub = (value: unknown): value is PersistedScreenshotStub =>
  persistedScreenshotStubSchema.safeParse(value).success;

export const getViewportScreenshotDataUrl = (
  toolName: AgentToolName,
  value: unknown
): string | undefined =>
  toolName === SCREENSHOT_TOOL_NAME && isViewportScreenshotValue(value) ? value.dataUrl : undefined;
