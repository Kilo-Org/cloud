import next from 'next';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

const [dir] = process.argv.slice(2);
const rewrites = new URL('../../../ai-gateway-rewrites.mjs', import.meta.url);
await mkdir(join(dir, 'pages'));
await writeFile(join(dir, 'pages/index.js'), 'export default function Page() { return null; }');
await writeFile(
  join(dir, 'next.config.mjs'),
  `import { buildAiGatewayRewrites } from ${JSON.stringify(rewrites.href)};
   export default { async rewrites() {
     return { beforeFiles: buildAiGatewayRewrites(process.env), afterFiles: [], fallback: [] };
   } };`
);
process.chdir(dir);
const app = next({ dev: true, dir });
await app.prepare();
const server = createServer(app.getRequestHandler());
server.listen(0, '127.0.0.1');
await once(server, 'listening');
process.send(`http://127.0.0.1:${server.address().port}`);
