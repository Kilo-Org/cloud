/**
 * Runs the scheduled jobs in the order the counter promise depends on: the summary always runs,
 * the synthetic pages health probe runs in its own isolated try/catch so it can never break other
 * alerting jobs, and an alerting failure still fails the cron run afterwards (its `AggregateError`
 * is the only report of a broken evaluation path). Kept here, away from the Worker entrypoint, so
 * it is testable without `cloudflare:workers`.
 */
export async function runScheduledJobs(
  evaluateAlerts: () => Promise<void>,
  summarize: () => Promise<void>,
  probePagesHealth?: () => Promise<void>
): Promise<void> {
  const pagesProbePromise = probePagesHealth
    ? Promise.resolve()
        .then(probePagesHealth)
        .catch(error => {
          console.error(
            JSON.stringify({
              event: 'pages_health_probe_error',
              error: error instanceof Error ? error.message : String(error),
            })
          );
        })
    : undefined;

  let alertingFailure: unknown;
  try {
    await evaluateAlerts();
  } catch (error) {
    alertingFailure = error;
  }
  await pagesProbePromise;
  await summarize();
  if (alertingFailure !== undefined) throw alertingFailure;
}
