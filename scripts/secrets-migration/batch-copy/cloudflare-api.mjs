import { ACCOUNT_ID } from '../runtime-copy/src/core.mjs';

// Names-only Cloudflare reads for the export, plus the one delete clean mode needs. No call here
// returns a secret value: the secrets and Store endpoints list names, types and scopes only.

const API = 'https://api.cloudflare.com/client/v4';
const TIMEOUT_MS = 30_000;
const PAGE_SIZE = 100;

export function cloudflareApi({ token, accountId = ACCOUNT_ID, fetchImpl = fetch }) {
  if (typeof token !== 'string' || token.length === 0)
    throw new Error('CLOUDFLARE_API_TOKEN unset');

  async function request(method, path, { missing } = {}) {
    const response = await fetchImpl(`${API}/accounts/${accountId}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 404 && missing !== undefined) return missing;
    let body;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    if (!response.ok || body?.success !== true) {
      // The path names a script or store at most; no response text is relayed.
      throw new Error(
        `Cloudflare ${method} ${path.split('?')[0]} failed (HTTP ${response.status})`
      );
    }
    return body;
  }

  async function list(path) {
    const items = [];
    for (let page = 1; ; page++) {
      const separator = path.includes('?') ? '&' : '?';
      const body = await request('GET', `${path}${separator}page=${page}&per_page=${PAGE_SIZE}`);
      items.push(...(body.result ?? []));
      const pages = body.result_info?.total_pages;
      if (!Number.isSafeInteger(pages) || page >= pages) return items;
    }
  }

  const script = name => `/workers/scripts/${encodeURIComponent(name)}`;

  return {
    /** Every Worker script name in the account. */
    async scripts() {
      const body = await request('GET', '/workers/scripts');
      return (body.result ?? []).map(({ id }) => id).filter(id => typeof id === 'string');
    },
    /** `[{ name, type }]`, or undefined when the script does not exist. */
    async secrets(name) {
      const body = await request('GET', `${script(name)}/secrets`, { missing: null });
      return body
        ? body.result.map(({ name: secret, type }) => ({ name: secret, type }))
        : undefined;
    },
    /** The script's live cron expressions, or undefined when the script does not exist. */
    async schedules(name) {
      const body = await request('GET', `${script(name)}/schedules`, { missing: null });
      return body ? (body.result?.schedules ?? []).map(({ cron }) => cron) : undefined;
    },
    /** The script's bindings without values (`[{ name, type, store_id?, secret_name? }]`). */
    async bindings(name) {
      const body = await request('GET', `${script(name)}/settings`, { missing: null });
      return body ? (body.result?.bindings ?? []) : undefined;
    },
    /** `[{ id, name }]` of every Secrets Store. */
    async stores() {
      return (await list('/secrets_store/stores')).map(({ id, name }) => ({ id, name }));
    },
    /** `[{ name, scopes }]` of every entry in one store. */
    async storeSecrets(storeId) {
      const items = await list(`/secrets_store/stores/${encodeURIComponent(storeId)}/secrets`);
      return items.map(({ name, scopes }) => ({ name, scopes }));
    },
    /** Deletes a script; `absent` when it never existed or is already gone. */
    async deleteScript(name) {
      const body = await request('DELETE', `${script(name)}?force=true`, { missing: null });
      return body ? 'deleted' : 'absent';
    },
  };
}

/** Every account script with its names-only secrets and bindings (eight requests at a time). */
export async function readScripts(api) {
  const names = await api.scripts();
  const scripts = [];
  for (let start = 0; start < names.length; start += 8) {
    const batch = await Promise.all(
      names.slice(start, start + 8).map(async name => {
        const [secrets, bindings] = await Promise.all([api.secrets(name), api.bindings(name)]);
        return { name, secrets: secrets ?? [], bindings: bindings ?? [] };
      })
    );
    scripts.push(...batch);
  }
  return scripts;
}
