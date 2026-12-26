# Performance Memory

## Request logs Project ID filter input

- Area: `apps/web/src/components/organizations/request-logs/RequestLogsPage.tsx`
- Interaction: typing in the Project ID filter while the organization request logs table shows the maximum 100 rows.
- Change: keep the raw input and debounce inside the Project ID filter component so keystrokes only update that input. The page-level filter and table query update after the 300 ms debounce commits, and each scope starts with an empty filter.
- Measurement method: mounted the production component with 100 request rows in a headless DOM environment and measured eight rapid input events from dispatch through the React commit, using seven fresh-mount samples per revision. Browser paint timing was not available in this environment.
- Evidence: the base revision medians were 387.8 ms per typing burst (samples 269.5-446.0 ms); the candidate revision medians were 2.1 ms (samples 2.0-2.7 ms). The reduction is far above the sample spread.
- Regression guard: `RequestLogsPage.test.ts` asserts that typing before the debounce does not re-render the request logs table/details wrapper, and that the debounced query receives the exact Project ID including whitespace and punctuation. Committed tests use deterministic render checks rather than wall-clock thresholds.

## Notification locale catalog cold-start evaluation

- Area: `apps/mobile/src/lib/notification-actions.ts`, `apps/mobile/src/lib/needs-input-notification.ts`
- Interaction: cold start and headless notification paths that never format a generic preview.
- Change: load `@kilocode/notifications/i18n` with `await import(...)` only inside the already-async generic-preview branches, instead of statically importing it from the two modules reached by cold-start (`_layout.tsx`, `notifications.ts`, `active-sessions-live-sync-mount.tsx`) and headless dismiss paths.
- Measurement method: fresh Node processes imported the locale-backed notification entry (`packages/notifications/src/i18n-entry.ts`, the module the static imports evaluated at startup), measuring module-evaluation time and heap delta against a control process that performed no import. Six post-warmup samples were taken per side. The minified module closure was also sized to record the catalog bytes involved. Metro still ships the lazy module for offline generic previews; the measured gain is deferring catalog parsing and `i18next` initialization off cold start, not shrinking the binary.
- Evidence: the locale module evaluated 87 JSON catalogs (~326 KiB raw; ~935 KiB minified module closure including `i18next`) in 268.7-285.5 ms (median 276.9 ms) with a 10.5-14.4 MB heap delta (median 12.0 MB); the control samples were 0 ms and 0 MB delta (steady heap ~7.3 MB). The gain is far above run-to-run spread.
- Regression guard: `notification-actions.test.ts` and `needs-input-notification.test.ts` reset modules, mock `@kilocode/notifications/i18n`, and assert that importing the modules, dismissing headlessly, and producing `full`/unset previews never evaluate it, while a `generic` preview lazily loads it and produces the expected copy. Committed tests use deterministic module-evaluation checks rather than wall-clock thresholds.
