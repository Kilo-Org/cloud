/**
 * The manual-review form's platforms, in the order its picker renders them.
 * The URL placeholder and host pattern on the screen, the picker's radio
 * groups, and the start-failure copy all key off this one tuple, so adding a
 * platform is a single edit that the compiler then checks everywhere.
 */
import { PERSONAL_CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';

export const MANUAL_REVIEW_PLATFORMS = PERSONAL_CODE_REVIEW_PLATFORMS;

export type ManualReviewPlatform = (typeof MANUAL_REVIEW_PLATFORMS)[number];
