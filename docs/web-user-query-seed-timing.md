# Web user-query seed timing

`PrefetchedOrganizations` resolves the signed-in user during SSR and hands it
to `SeedUserQuery` inside its streamed boundary. `PrefetchedOrganizations`
renders in a `Suspense` boundary as a sibling of the app shell, so the shell and
page children stream immediately while the user and organizations prefetch
finishes or reaches its deadline.

`SeedUserQuery` seeds the React Query `['user']` cache when that streamed
boundary renders on the client, after the app shell has streamed. Client
components such as the sidebar footer's `useUser()` consumer then read the
seeded user instead of starting from a pending fetch, which avoids a hydration
mismatch between the server's skeleton markup and the client's resolved footer.

The customer-source survey intentionally returns `null` until after mount and
decides its visibility client-side, so it does not rely on the SSR seed for its
initial markup.
