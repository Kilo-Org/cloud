import { startFakeUtsServer } from './fake-uts-server';

/** One fake UTS for the whole run: every worker's sessions live in it. Returns the teardown. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const server = await startFakeUtsServer();
  return server.close;
}
