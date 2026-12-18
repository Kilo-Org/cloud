CREATE INDEX `IX_case_results_slot` ON `case_results` (`model`,`variant`,`rep`,`case_id`,`run_id`) WHERE "case_results"."error" IS NULL AND "case_results"."timed_out" = 0 AND "case_results"."exit_code" = 0;
--> statement-breakpoint
CREATE INDEX `IX_pending_decider_outputs_slot` ON `pending_decider_outputs` (`model`,`variant`,`rep`,`case_id`,`run_id`);
--> statement-breakpoint
CREATE INDEX `IX_paid_benchmark_request_cases_failed_case` ON `paid_benchmark_request_cases` (`engine_identity`,`model`,`variant`,`rep`,`case_id`) WHERE "paid_benchmark_request_cases"."status" = 'failed';
--> statement-breakpoint
UPDATE `paid_benchmark_request_cases` AS rc
SET status = CASE WHEN run.result_usable = 1 THEN 'done' ELSE 'failed' END,
  reason = CASE WHEN run.result_usable = 1 THEN NULL
    ELSE COALESCE(run.failure_reason, 'The measurement finished without a usable result.') END,
  updated_at = run.updated_at
FROM `benchmark_case_runs` AS run
WHERE run.engine_identity = rc.engine_identity
  AND run.model = rc.model AND run.variant = rc.variant
  AND run.rep = rc.rep AND run.case_id = rc.case_id
  AND (rc.generation IS NULL OR rc.generation = run.generation)
  AND rc.status IN ('queued', 'running')
  AND run.status IN ('settled', 'failed')
  AND EXISTS (
    SELECT 1 FROM `paid_benchmark_requests` AS req
    WHERE req.id = rc.request_id AND req.status IN ('preparing', 'active', 'paused')
  );
--> statement-breakpoint
UPDATE `paid_benchmark_request_cases` AS rc
SET status = 'done', reason = NULL, updated_at = run.updated_at
FROM `benchmark_case_runs` AS run
WHERE run.engine_identity = rc.engine_identity
  AND run.model = rc.model AND run.variant = rc.variant
  AND run.rep = rc.rep AND run.case_id = rc.case_id
  AND (rc.generation IS NULL OR rc.generation = run.generation)
  AND rc.status = 'failed'
  AND run.status IN ('settled', 'failed')
  AND run.result_usable = 1
  AND EXISTS (
    SELECT 1 FROM `paid_benchmark_requests` AS req
    WHERE req.id = rc.request_id AND req.status IN ('preparing', 'active', 'paused')
  );
