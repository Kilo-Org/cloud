# Performance Memory

## Request logs Project ID filter input

- Area: `apps/web/src/components/organizations/request-logs/RequestLogsPage.tsx`
- Interaction: typing in the Project ID filter while the organization request logs table shows the maximum 100 rows.
- Change: keep the raw input and debounce inside the Project ID filter component so keystrokes only update that input. The page-level filter and table query update after the 300 ms debounce commits, and each scope starts with an empty filter.
- Measurement method: mounted the production component with 100 request rows in a headless DOM environment and measured eight rapid input events from dispatch through the React commit, using seven fresh-mount samples per revision. Browser paint timing was not available in this environment.
- Evidence: the base revision medians were 387.8 ms per typing burst (samples 269.5-446.0 ms); the candidate revision medians were 2.1 ms (samples 2.0-2.7 ms). The reduction is far above the sample spread.
- Regression guard: `RequestLogsPage.test.ts` asserts that typing before the debounce does not re-render the request logs table/details wrapper, and that the debounced query receives the exact Project ID including whitespace and punctuation. Committed tests use deterministic render checks rather than wall-clock thresholds.

## Mobile i18n catalog bundle size

- Area: `apps/mobile/metro.config.js`, `apps/mobile/src/i18n/catalogs.ts`, `apps/mobile/src/i18n/load-catalog.ts`
- Interaction: cold start and language switching with the 86 non-English localization catalogs.
- Change: redirect non-English catalog requires originating from `apps/mobile/src/i18n/catalogs.ts` to minified `.txt` file assets generated from `src/i18n/locales/*.json`, and read those assets on demand with `expo-asset` and `expo-file-system`. English stays statically bundled for startup and fallback.
- Measurement method: exported the production iOS bundle with `expo export --platform ios --no-minify` for the base revision (detached worktree at the parent commit) and the candidate revision, comparing the emitted Hermes bundle byte size and scanning the bundle for sample strings from each non-English catalog.
- Evidence: the base main JS bundle was 64,553,914 bytes (63,041 KiB) and 86/86 non-English catalogs were present in it; the candidate main JS bundle was 35,203,738 bytes (34,379 KiB) and 0/86 were present. Main bundle size fell by 29,350,176 bytes (28 MiB, 45.5%). The 86 generated catalog assets total 31,557,285 bytes in the exported assets directory, so they remain offline-available without being parsed at startup.
- Regression guard: `scripts/metro-i18n-catalog-assets.test.ts` asserts every non-English catalog required from `catalogs.ts` resolves to its generated `.txt` asset on iOS and Android, English and other importers stay JSON modules, and asset contents match the source catalogs. `src/i18n/load-catalog.test.ts` covers asset-ID parsing, malformed catalog data, and backend failure handling without wall-clock assertions.
