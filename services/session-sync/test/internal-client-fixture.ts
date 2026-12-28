/**
 * A minimal Worker behind a service binding for the internal client's workerd test. It answers one
 * valid precreate, answers a second session with a 302 whose target counts the requests it
 * receives, and reports that count. It never talks to Session Sync itself.
 */
export function sessionSyncClientFixture() {
  return {
    serviceBindings: { SESSION_SYNC_CLIENT_FIXTURE: { name: 'session-sync-client-fixture' } },
    workers: [
      {
        name: 'session-sync-client-fixture',
        modules: true as const,
        script: `
          let redirectTargetHits = 0;
          const session = {
            sessionID: 'ses_fixture',
            tenant: { type: 'user', id: 'user-1' },
            creatorID: 'user-1',
            producerEpoch: 1,
            hostedAllocationID: 'alloc-1',
            sourceID: null,
            retentionPolicy: 'hosted_explicit',
            cloudAgentSessionId: null,
            createdOnPlatform: null,
            title: null,
            deleted: false,
            deletedAt: null,
          };
          export default {
            async fetch(request) {
              const url = new URL(request.url);
              if (url.pathname === '/fixture/reset') {
                redirectTargetHits = 0;
                return Response.json({ hits: redirectTargetHits });
              }
              if (url.pathname === '/fixture/hits') {
                return Response.json({ hits: redirectTargetHits });
              }
              if (url.pathname === '/fixture/redirect-target') {
                redirectTargetHits += 1;
                return Response.json({ created: true, adopted: false, session });
              }
              if (url.pathname.endsWith('/precreate')) {
                if (url.pathname.includes('/ses_redirected/')) {
                  return Response.redirect('https://session-sync.test/fixture/redirect-target', 302);
                }
                return Response.json({ created: true, adopted: false, session });
              }
              return new Response('not found', { status: 404 });
            },
          };
        `,
      },
    ],
  };
}
