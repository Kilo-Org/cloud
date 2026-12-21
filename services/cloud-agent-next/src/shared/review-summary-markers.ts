// Re-export the canonical review summary markers for the cloud-agent-next
// shared contract and its wrapper, which resolves workspace packages through
// this service's dependencies.
export {
  KILO_COUNCIL_VERDICT_END,
  KILO_COUNCIL_VERDICT_START,
  KILO_REVIEW_GUIDANCE_MARKER,
  KILO_REVIEW_HISTORY_END,
  KILO_REVIEW_HISTORY_ENTRY,
  KILO_REVIEW_HISTORY_START,
  KILO_REVIEW_PUBLICATION_FAILURE_MARKER,
  KILO_REVIEW_SUMMARY_MARKER,
  KILO_REVIEW_SUMMARY_MISSING_MARKER,
  KILO_USAGE_FOOTER_MARKER,
} from '@kilocode/app-shared/code-review';
