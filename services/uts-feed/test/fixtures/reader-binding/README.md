# FeedReader test fixture

Start a signed synthetic feed with `createUtsFixture()` from `@kilocode/worker-uts-auth/testing`.
Pass its `.feed` to `startFeedReaderFixture()` from `server.ts`. In the caller's test config, bind
`UTS_FEED` to service `feed-reader-test-fixture`, entrypoint `FeedReader`, with these props:

- `caller`: the caller's exact test Worker name.
- `fixtureOrigin`: the returned loopback `origin`.
- `fixtureKey`: the returned per-run synthetic key marker. This is not a UTS signing key. Don't log it.

Run `run-local.sh <absolute caller config> <HTTP port> <inspector port>` from this directory. It adds
the fixture config and forces Wrangler to run on loopback with `--local`. Close the fixture server
with the returned `close()` when finished. The RPC rejects a missing marker before any fetch, and
the loopback server rejects an incorrect marker before it reads the synthetic feed.

## Remote preview boundary

Wrangler 4.135.0 does not expose a local/remote discriminator to the custom build. A deliberate,
credentialed direct `wrangler dev --remote` with `FEED_READER_FIXTURE_LOCAL=1` can bypass the launcher
and upload an **edge preview** of this test fixture. This is not a deployment: the fixture has no
production bindings, and its signing keys are synthetic and held by the loopback driver, not the
Worker bundle. The fixture's public HTTP handler always returns 404. Use the launcher, not remote dev.

The custom build still rejects `wrangler deploy` and `wrangler versions upload`. The repository's
Worker deployment discovery explicitly excludes `*/test/fixtures/*`, including this config.
