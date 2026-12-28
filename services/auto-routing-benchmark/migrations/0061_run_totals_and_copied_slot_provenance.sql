ALTER TABLE `case_results` ADD `copied_from_run_id` text;
--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `total_cost_usd` real;
--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `measured_cases` integer;
--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `errored_cases` integer;
--> statement-breakpoint
-- Late results can still be graded into a terminal run (pending-output recovery, an
-- in-flight cancellation, or a stale-run sweep). Keep the persisted tallies exact by
-- refreshing them in the same transaction as any late case_results write; running runs
-- maintain their totals live and are skipped.
CREATE TRIGGER `case_results_terminal_totals_insert`
AFTER INSERT ON `case_results`
BEGIN
  UPDATE `benchmark_runs`
  SET
    `total_cost_usd` = (
      SELECT SUM(`result`.`cost_usd`) FROM `case_results` AS `result`
      WHERE `result`.`run_id` = NEW.`run_id`
    ),
    `measured_cases` = (
      SELECT COUNT(*) FROM `case_results` AS `result`
      WHERE `result`.`run_id` = NEW.`run_id`
    ),
    `errored_cases` = (
      SELECT COALESCE(SUM(CASE WHEN `result`.`error` IS NOT NULL OR `result`.`timed_out` = 1 THEN 1 ELSE 0 END), 0)
      FROM `case_results` AS `result`
      WHERE `result`.`run_id` = NEW.`run_id`
    )
  WHERE `id` = NEW.`run_id` AND `status` <> 'running';
END;
--> statement-breakpoint
CREATE TRIGGER `case_results_terminal_totals_update`
AFTER UPDATE ON `case_results`
BEGIN
  UPDATE `benchmark_runs`
  SET
    `total_cost_usd` = (
      SELECT SUM(`result`.`cost_usd`) FROM `case_results` AS `result`
      WHERE `result`.`run_id` = NEW.`run_id`
    ),
    `measured_cases` = (
      SELECT COUNT(*) FROM `case_results` AS `result`
      WHERE `result`.`run_id` = NEW.`run_id`
    ),
    `errored_cases` = (
      SELECT COALESCE(SUM(CASE WHEN `result`.`error` IS NOT NULL OR `result`.`timed_out` = 1 THEN 1 ELSE 0 END), 0)
      FROM `case_results` AS `result`
      WHERE `result`.`run_id` = NEW.`run_id`
    )
  WHERE `id` = NEW.`run_id` AND `status` <> 'running';
END;
