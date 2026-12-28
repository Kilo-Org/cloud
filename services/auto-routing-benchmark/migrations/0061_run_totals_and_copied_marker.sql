ALTER TABLE `case_results` ADD `copied_from_prior` integer;
--> statement-breakpoint
-- Per-run totals derived from case_results, maintained in-transaction by triggers so
-- admin run-list polls read one primary-key row per run instead of re-aggregating
-- every case result row. Runs with no case results have no row.
CREATE TABLE `benchmark_run_totals` (
	`run_id` text PRIMARY KEY NOT NULL,
	`total_cost_usd` real,
	`costed_cases` integer NOT NULL,
	`measured_cases` integer NOT NULL,
	`errored_cases` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `benchmark_run_totals` (`run_id`, `total_cost_usd`, `costed_cases`, `measured_cases`, `errored_cases`)
SELECT
	`run_id`,
	SUM(`cost_usd`),
	COUNT(`cost_usd`),
	COUNT(*),
	SUM(CASE WHEN `error` IS NOT NULL OR `timed_out` = 1 THEN 1 ELSE 0 END)
FROM `case_results`
GROUP BY `run_id`;
--> statement-breakpoint
-- A new case row is O(1): bump the run's row instead of recomputing the whole run.
CREATE TRIGGER `benchmark_run_totals_case_insert`
AFTER INSERT ON `case_results`
BEGIN
	INSERT INTO `benchmark_run_totals` (
		`run_id`, `total_cost_usd`, `costed_cases`, `measured_cases`, `errored_cases`
	) VALUES (
		NEW.`run_id`,
		NEW.`cost_usd`,
		CASE WHEN NEW.`cost_usd` IS NULL THEN 0 ELSE 1 END,
		1,
		CASE WHEN NEW.`error` IS NOT NULL OR NEW.`timed_out` = 1 THEN 1 ELSE 0 END
	)
	ON CONFLICT (`run_id`) DO UPDATE SET
		`total_cost_usd` = CASE
			WHEN excluded.`costed_cases` = 0 THEN `benchmark_run_totals`.`total_cost_usd`
			WHEN `benchmark_run_totals`.`total_cost_usd` IS NULL THEN excluded.`total_cost_usd`
			ELSE `benchmark_run_totals`.`total_cost_usd` + excluded.`total_cost_usd`
		END,
		`costed_cases` = `benchmark_run_totals`.`costed_cases` + excluded.`costed_cases`,
		`measured_cases` = `benchmark_run_totals`.`measured_cases` + 1,
		`errored_cases` = `benchmark_run_totals`.`errored_cases` + excluded.`errored_cases`;
END;
--> statement-breakpoint
-- Recompute only when a change can move a total; an unchanged value or unrelated
-- diagnostic update leaves the run's totals row untouched.
CREATE TRIGGER `benchmark_run_totals_case_update`
AFTER UPDATE ON `case_results`
WHEN OLD.`run_id` IS NOT NEW.`run_id`
	OR OLD.`cost_usd` IS NOT NEW.`cost_usd`
	OR (OLD.`error` IS NOT NULL) IS NOT (NEW.`error` IS NOT NULL)
	OR OLD.`timed_out` IS NOT NEW.`timed_out`
BEGIN
	-- A re-keyed row changes two runs: clear the old run before recomputing the new.
	DELETE FROM `benchmark_run_totals`
	WHERE `run_id` = OLD.`run_id` AND OLD.`run_id` IS NOT NEW.`run_id`;
	INSERT INTO `benchmark_run_totals` (
		`run_id`, `total_cost_usd`, `costed_cases`, `measured_cases`, `errored_cases`
	)
	SELECT
		OLD.`run_id`,
		SUM(`cost_usd`),
		COUNT(`cost_usd`),
		COUNT(*),
		SUM(CASE WHEN `error` IS NOT NULL OR `timed_out` = 1 THEN 1 ELSE 0 END)
	FROM `case_results`
	WHERE `run_id` = OLD.`run_id` AND OLD.`run_id` IS NOT NEW.`run_id`
	HAVING COUNT(*) > 0;
	INSERT INTO `benchmark_run_totals` (
		`run_id`, `total_cost_usd`, `costed_cases`, `measured_cases`, `errored_cases`
	)
	SELECT
		NEW.`run_id`,
		SUM(`cost_usd`),
		COUNT(`cost_usd`),
		COUNT(*),
		SUM(CASE WHEN `error` IS NOT NULL OR `timed_out` = 1 THEN 1 ELSE 0 END)
	FROM `case_results`
	WHERE `run_id` = NEW.`run_id`
	HAVING COUNT(*) > 0
	ON CONFLICT (`run_id`) DO UPDATE SET
		`total_cost_usd` = excluded.`total_cost_usd`,
		`costed_cases` = excluded.`costed_cases`,
		`measured_cases` = excluded.`measured_cases`,
		`errored_cases` = excluded.`errored_cases`;
END;
--> statement-breakpoint
-- A delete recomputes the run exactly, restoring `total_cost_usd` to null when the
-- last costed case leaves, and removes the row when the run has no cases left.
CREATE TRIGGER `benchmark_run_totals_case_delete`
AFTER DELETE ON `case_results`
BEGIN
	DELETE FROM `benchmark_run_totals` WHERE `run_id` = OLD.`run_id`;
	INSERT INTO `benchmark_run_totals` (
		`run_id`, `total_cost_usd`, `costed_cases`, `measured_cases`, `errored_cases`
	)
	SELECT
		OLD.`run_id`,
		SUM(`cost_usd`),
		COUNT(`cost_usd`),
		COUNT(*),
		SUM(CASE WHEN `error` IS NOT NULL OR `timed_out` = 1 THEN 1 ELSE 0 END)
	FROM `case_results`
	WHERE `run_id` = OLD.`run_id`
	HAVING COUNT(*) > 0;
END;
