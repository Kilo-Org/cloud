export * from './shared-exports';
// Static export names keep the Workers tooling's entrypoint scan aware of these RPC classes.
export { FeedReads, SignerKeys, WidgetGrantReads, TicketRedeemer } from './shared-exports';
export { UtsFeedDO } from './feed/UtsFeedDO';

import type { Env } from './env';
import { scheduled } from './scheduled';
import { handleRequest } from './http';

export default {
  fetch: handleRequest,
  scheduled,
} satisfies ExportedHandler<Env>;
