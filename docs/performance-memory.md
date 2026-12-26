# Performance Memory

## Request logs Project ID filter input

- Area: `apps/web/src/components/organizations/request-logs/RequestLogsPage.tsx`
- Interaction: typing in the Project ID filter while the organization request logs table shows the maximum 100 rows.
- Change: keep the raw input and debounce inside the Project ID filter component so keystrokes only update that input. The page-level filter and table query update after the 300 ms debounce commits, and each scope starts with an empty filter.
- Measurement method: mounted the production component with 100 request rows in a headless DOM environment and measured eight rapid input events from dispatch through the React commit, using seven fresh-mount samples per revision. Browser paint timing was not available in this environment.
- Evidence: the base revision medians were 387.8 ms per typing burst (samples 269.5-446.0 ms); the candidate revision medians were 2.1 ms (samples 2.0-2.7 ms). The reduction is far above the sample spread.
- Regression guard: `RequestLogsPage.test.ts` asserts that typing before the debounce does not re-render the request logs table/details wrapper, and that the debounced query receives the exact Project ID including whitespace and punctuation. Committed tests use deterministic render checks rather than wall-clock thresholds.
