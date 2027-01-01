import {
  createLocalOidcToken,
  startLocalBlobServer,
} from '../lib/kfactory/m0-smoke/local/local-blob-server';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const port = Number(required('KFACTORY_LOCAL_BLOB_PORT'));
  const storeId = required('KFACTORY_LOCAL_BLOB_STORE_ID');
  const token = process.env.KFACTORY_LOCAL_BLOB_TOKEN?.trim() || createLocalOidcToken();
  const dataDir = required('KFACTORY_LOCAL_BLOB_DATA_DIR');
  const publicUrl = required('KFACTORY_LOCAL_BLOB_PUBLIC_URL');
  const server = await startLocalBlobServer({
    port,
    host: '0.0.0.0',
    storeId,
    token,
    dataDir,
    publicUrl,
  });
  process.stdout.write(
    `${JSON.stringify({ event: 'local_blob_ready', port: server.port, url: publicUrl, storeId })}\n`
  );
  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => {
    void shutdown();
  });
  process.on('SIGINT', () => {
    void shutdown();
  });
}

void main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
