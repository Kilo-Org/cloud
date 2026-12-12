/**
 * Stable Axiom event names for the default-off fixed-thread resolution feature.
 * One name per distinct outcome, with a bounded `reason` field for the cause.
 */
export const THREAD_RESOLUTION_EVENTS = {
  bindingSkipped: 'code_review_thread_resolution_binding_skipped',
  candidatesUnavailable: 'code_review_thread_resolution_candidates_unavailable',
  bindingInvalid: 'code_review_thread_resolution_binding_invalid',
  optInOff: 'code_review_thread_resolution_opt_in_off',
  integrationUnavailable: 'code_review_thread_resolution_integration_unavailable',
  credentialUnavailable: 'code_review_thread_resolution_credential_unavailable',
  manifestInvalid: 'code_review_thread_resolution_manifest_invalid',
  evidenceUnverifiable: 'code_review_thread_resolution_evidence_unverifiable',
  candidateRejected: 'code_review_thread_resolution_candidate_rejected',
  writeFailed: 'code_review_thread_resolution_write_failed',
  writeAmbiguous: 'code_review_thread_resolution_write_ambiguous',
  resolved: 'code_review_thread_resolution_resolved',
  result: 'code_review_thread_resolution_result',
} as const;
