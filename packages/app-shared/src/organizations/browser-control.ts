// How Kilo clients may drive a browser for this organization's members: anything the
// member configured, the bundled Playwright browser only, or no browser tools at all.
// The single canonical list: packages/db builds its stored schema from this tuple and
// the audit detail validator derives its browser-policy tags from it.
export const ORGANIZATION_BROWSER_CONTROL_MODES = ['allow', 'playwright_only', 'off'] as const;
