// To refresh these heuristics from production traffic, use the user-agent-labels skill.

// Product names are matched exactly, not as prefixes: e.g. kilo-proxy is not Kilo.
const appNames = new Map<string, string>([
  ['kilo-code', 'Kilo Code'],
  ['kilocode', 'Kilo Code'],
  ['kilo-cli', 'Kilo CLI'],
  ['kilocode-cli', 'Kilo CLI'],
  ['claude-cli', 'Claude Code'],
  ['codex-tui', 'Codex CLI'],
  ['codex_cli_rs', 'Codex CLI'],
  ['codex_exec', 'Codex CLI'],
  ['codex_vscode', 'Codex for VS Code'],
  ['pi', 'Pi'],
  ['pi.dev', 'Pi'],
  ['omp', 'Oh My Pi'],
  ['kimi-code-cli', 'Kimi Code CLI'],
  ['kimicli', 'Kimi Code CLI'],
  ['charm-crush', 'Crush'],
  ['factory-cli', 'Droid CLI'],
  ['githubcopilotchat', 'GitHub Copilot Chat'],
  ['qwencode', 'Qwen Code'],
  ['roocode', 'Roo Code'],
  ['cline', 'Cline'],
  ['antigravity', 'Antigravity'],
  ['deepseek-harness', 'DeepSeek Harness'],
  ['rikkahub-android', 'RikkaHub'],
  ['workbuddy', 'WorkBuddy'],
  ['codebuddy', 'CodeBuddy'],
  ['zed', 'Zed'],
  ['cherrystudio', 'Cherry Studio'],
  ['litellm', 'LiteLLM'],
  ['astrbot', 'AstrBot'],
  ['anythingllm', 'AnythingLLM'],
  ['chatwise', 'ChatWise'],
  ['iterm2', 'iTerm2'],
  ['wordpress', 'WordPress'],
  ['qwenpaw', 'QwenPaw'],
  ['zcode', 'ZCode'],
  ['g4f', 'g4f'],
]);

const clientNames = new Map<string, string>([
  ['next.js', 'Next.js'],
  ['python-requests', 'Python Requests'],
  ['aiohttp', 'aiohttp'],
  ['python-urllib', 'Python urllib'],
  ['python-httpx', 'HTTPX'],
  ['httpx', 'HTTPX'],
  ['curl', 'curl'],
  ['node', 'Node.js'],
  ['undici', 'Undici'],
  ['bun', 'Bun'],
  ['deno', 'Deno'],
  ['okhttp', 'OkHttp'],
  ['go-http-client', 'Go HTTP Client'],
  ['java-http-client', 'Java HTTP Client'],
  ['axios', 'Axios'],
  ['guzzlehttp', 'GuzzleHttp'],
  ['lua-resty-http', 'lua-resty-http'],
  ['node-fetch', 'node-fetch'],
  ['dart', 'Dart'],
  ['cfnetwork', 'CFNetwork'],
  ['dalvik', 'Dalvik'],
  ['ktor-client', 'Ktor'],
  ['reactornetty', 'Reactor Netty'],
  ['apache-httpclient', 'Apache HttpClient'],
  ['fasthttp', 'fasthttp'],
  ['ureq', 'ureq'],
  ['reqwest', 'reqwest'],
  ['python-urllib3', 'urllib3'],
  ['ruby', 'Ruby'],
  ['tauri-plugin-http', 'Tauri HTTP Plugin'],
]);

// Also used to rejoin camel-case splits, e.g. OpenAIClient -> Open AI Client -> OpenAI Client.
const wordNames = new Map<string, string>([
  ['ai', 'AI'],
  ['api', 'API'],
  ['cli', 'CLI'],
  ['crewai', 'CrewAI'],
  ['github', 'GitHub'],
  ['gpt', 'GPT'],
  ['http', 'HTTP'],
  ['js', 'JS'],
  ['litellm', 'LiteLLM'],
  ['llm', 'LLM'],
  ['mcp', 'MCP'],
  ['minimax', 'MiniMax'],
  ['n8n', 'n8n'],
  ['openai', 'OpenAI'],
  ['openclaw', 'OpenClaw'],
  ['opencode', 'OpenCode'],
  ['powershell', 'PowerShell'],
  ['sdk', 'SDK'],
  ['ui', 'UI'],
]);

const sdkLanguages = new Map<string, string>([
  ['python', 'Python'],
  ['js', 'JavaScript'],
  ['go', 'Go'],
  ['java', 'Java'],
]);

// Compatibility tokens in browser and Electron agents that never name the client.
const browserTokens = new Set([
  'mozilla',
  'applewebkit',
  'chrome',
  'safari',
  'electron',
  'version',
  'mobile',
]);

type Product = { name: string; lowerName: string; path: string[] };

const MAX_CACHE_ENTRIES = 1000;
const MAX_CACHEABLE_KEY_LENGTH = 512;
const CACHE_TTL_MS = 5 * 60 * 1000;
const NO_PATH: string[] = [];

type CacheEntry = { value: string; expiresAt: number };
const userAgentNameCache = new Map<string, CacheEntry>();

/** Clears the memoized user-agent labels. */
export function clearUserAgentNameCache(): void {
  userAgentNameCache.clear();
}

function isWhitespace(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 160 ||
    code === 5760 ||
    (code >= 8192 && code <= 8202) ||
    code === 8232 ||
    code === 8233 ||
    code === 8239 ||
    code === 8287 ||
    code === 12288 ||
    code === 65279
  );
}

function isTokenStart(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTokenChar(code: number): boolean {
  return (
    isTokenStart(code) ||
    code === 45 || // -
    code === 46 || // .
    code === 37 || // %
    code === 43 || // +
    code === 95 // _
  );
}

function isUrlAt(input: string, index: number): boolean {
  const length = input.length;
  if (index + 7 > length) return false;
  if ((input.charCodeAt(index) | 32) !== 104) return false; // h
  if ((input.charCodeAt(index + 1) | 32) !== 116) return false; // t
  if ((input.charCodeAt(index + 2) | 32) !== 116) return false; // t
  if ((input.charCodeAt(index + 3) | 32) !== 112) return false; // p
  let colon = index + 4;
  if ((input.charCodeAt(colon) | 32) === 115) {
    colon++; // s
    if (colon + 3 > length) return false;
  }
  return (
    input.charCodeAt(colon) === 58 && // :
    input.charCodeAt(colon + 1) === 47 && // /
    input.charCodeAt(colon + 2) === 47 // /
  );
}

// Comments can contain arbitrary text or URLs; only top-level product tokens identify clients.
function getProducts(userAgent: string): Product[] {
  const input = userAgent.slice(0, 4096);
  const length = input.length;
  const products: Product[] = [];
  let tokenStart = -1;
  let depth = 0;
  let escaped = false;
  let inUrl = false;

  const finishToken = (end: number) => {
    if (tokenStart < 0) return;
    const start = tokenStart;
    tokenStart = -1;
    if (!isTokenStart(input.charCodeAt(start))) return;
    let slashIndex = -1;
    for (let index = start + 1; index < end; index++) {
      const code = input.charCodeAt(index);
      if (code === 47) {
        slashIndex = index;
        break;
      }
      if (!isTokenChar(code)) return;
    }
    const name = decodeName(input.slice(start, slashIndex < 0 ? end : slashIndex));
    const path = slashIndex < 0 ? NO_PATH : input.slice(slashIndex + 1, end).split('/');
    products.push({ name, lowerName: name.toLowerCase(), path });
  };

  for (let index = 0; index < length; index++) {
    const code = input.charCodeAt(index);
    if (inUrl) {
      if (!isWhitespace(code)) continue;
      inUrl = false;
    }
    if (depth > 0) {
      if (escaped) escaped = false;
      else if (code === 92) escaped = true;
      else if (code === 40) depth++;
      else if (code === 41) depth--;
      continue;
    }
    // Skip the entire URL before interpreting parentheses as comments.
    if ((code === 104 || code === 72) && isUrlAt(input, index)) {
      tokenStart = -1;
      inUrl = true;
      continue;
    }
    if (code === 40) {
      finishToken(index);
      depth = 1;
    } else if (isWhitespace(code)) {
      finishToken(index);
    } else if (tokenStart < 0) {
      tokenStart = index;
    }
  }
  finishToken(length);

  return products;
}

// CFNetwork agents percent-encode app names, e.g. My%20App/1 CFNetwork/1.
function decodeName(name: string): string {
  if (!name.includes('%')) return name;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function appName(product: Product, next?: Product): string | undefined {
  const name = product.lowerName;
  const path = product.path.map(part => part.toLowerCase());
  const nextName = next?.lowerName;

  if (name === 'kilo' || name === 'kilo2') {
    if (path.includes('cli') || nextName === 'cli') return 'Kilo CLI';
    return 'Kilo';
  }
  if (name === 'opencode') {
    if (path.includes('cli') || nextName === 'cli') return 'OpenCode CLI';
    if (path.includes('desktop') || nextName === 'desktop') return 'OpenCode Desktop';
    return 'OpenCode';
  }
  if (name === 'codex') {
    if (path.includes('desktop') || nextName === 'desktop') return 'Codex Desktop';
    if (path.includes('cli') || nextName === 'cli') return 'Codex CLI';
    return 'Codex';
  }
  if (name === 'antigravity' && path.includes('cli')) return 'Google Antigravity CLI';
  return appNames.get(name);
}

function sdkName(product: Product, next?: Product): string | undefined {
  const name = product.lowerName;
  const language = sdkLanguages.get(product.path[0]?.toLowerCase() ?? '');
  if (name === 'ai' || name === 'ai-sdk' || name.startsWith('ai-sdk-')) return 'Vercel AI SDK';
  if (name === 'openai-python') return 'OpenAI Python SDK';
  if (name === 'openai-node') return 'OpenAI JavaScript SDK';
  if (name.startsWith('langchainjs')) return 'LangChain.js';
  if (name.startsWith('langchain4j')) return 'LangChain4j';
  if (name === 'spring-ai' || name.startsWith('spring-ai-')) return 'Spring AI';
  if (!language) return undefined;
  // The SDKs send `${client class name}/${language}`, e.g. OpenAIClientAsyncImpl/Java.
  const provider = /^(?:async)?(openai|anthropic)/.exec(name)?.[1];
  if (provider) return `${provider === 'anthropic' ? 'Anthropic' : 'OpenAI'} ${language} SDK`;
  if (name === 'agents' && language === 'Python') return 'OpenAI Agents SDK';
  // Bundlers minify the client class name, e.g. nt/JS 6.27.0. The major version tells the
  // SDKs apart: OpenAI's is 4 or later, Anthropic's is still 0.x.
  if (language !== 'JavaScript' || name.length > 3) return undefined;
  const major = Number(/^(\d+)\./.exec(next?.name ?? '')?.[1]);
  if (major >= 4) return 'OpenAI JavaScript SDK';
  if (major === 0) return 'Anthropic JavaScript SDK';
  return undefined;
}

function fallbackName(product: Product | undefined): string {
  if (!product || !/[a-z]/i.test(product.name)) return 'Unknown';
  // Reverse-DNS app IDs such as xyz.example.app are named by their second label.
  const reverseDns = /^(?:com|org|net|io|xyz|dev|app|ai|co)\.([a-z0-9-]+)\.[a-z0-9.-]+$/i.exec(
    product.name
  );
  const name = (reverseDns?.[1] ?? product.name)
    .replace(/[-_.]v?\d+(?:[._]\d+)*(?:[-+][a-z0-9.+-]+)?$/i, '')
    .replace(/[-_.](?:latest|stable|beta|alpha|nightly|preview|canary)$/i, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/[-_.\s]+/g, ' ')
    .trim();
  if (!name) return 'Unknown';
  const words: string[] = [];
  for (const word of name.split(' ')) {
    const joined = wordNames.get(`${words.at(-1) ?? ''}${word}`.toLowerCase());
    if (joined && words.length > 0) words[words.length - 1] = joined;
    else
      words.push(wordNames.get(word.toLowerCase()) ?? word.charAt(0).toUpperCase() + word.slice(1));
  }
  return words.join(' ').slice(0, 80);
}

function resolveUserAgentName(userAgent: string): string {
  const products = getProducts(userAgent);
  for (let index = 0; index < products.length; index++) {
    const name = appName(products[index], products[index + 1]);
    if (name) return name;
  }

  const names = new Set<string>();
  const nonBrowser: Product[] = [];
  for (const product of products) {
    names.add(product.lowerName);
    if (!browserTokens.has(product.lowerName)) nonBrowser.push(product);
  }
  // Browser variants and Electron include Chrome/Safari compatibility tokens. Electron
  // apps usually add their own product token, e.g. ExampleApp/1.0 Chrome/1 Electron/1.
  if (names.has('electron')) return nonBrowser[0] ? fallbackName(nonBrowser[0]) : 'Electron';
  if (names.has('edg') || names.has('edga') || names.has('edgios')) return 'Microsoft Edge';
  if (names.has('opr')) return 'Opera';
  if (names.has('samsungbrowser')) return 'Samsung Internet';
  if (names.has('fxios') || names.has('firefox')) return 'Firefox';
  if (names.has('headlesschrome')) return 'Headless Chrome';
  if (names.has('chrome') || names.has('crios')) return 'Chrome';
  if (names.has('safari')) return 'Safari';

  // A bare Mozilla/5.0 is a spoofed compatibility token, not a client name.
  const first = nonBrowser[0];
  // Keep an unrecognized leading app rather than replacing it with its embedded SDK.
  if (
    first &&
    !sdkName(first, nonBrowser[1]) &&
    !clientNames.has(first.lowerName) &&
    first.lowerName !== 'python'
  ) {
    return fallbackName(first);
  }
  for (let index = 0; index < nonBrowser.length; index++) {
    const name = sdkName(nonBrowser[index], nonBrowser[index + 1]);
    if (name) return name;
  }
  for (const product of nonBrowser) {
    const name = clientNames.get(product.lowerName);
    if (name) return name;
  }
  return fallbackName(first);
}

/** Returns a bounded, versionless best-effort name, without inferring from comments or URLs. */
export function getUserAgentName(userAgent: string | null | undefined): string {
  if (!userAgent) return 'Unknown';
  if (userAgent.length > MAX_CACHEABLE_KEY_LENGTH) return resolveUserAgentName(userAgent);

  const now = Date.now();
  const cached = userAgentNameCache.get(userAgent);
  if (cached) {
    if (cached.expiresAt > now) return cached.value;
    userAgentNameCache.delete(userAgent);
  }

  const name = resolveUserAgentName(userAgent);
  if (userAgentNameCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = userAgentNameCache.keys().next().value;
    if (oldest !== undefined) userAgentNameCache.delete(oldest);
  }
  userAgentNameCache.set(userAgent, { value: name, expiresAt: now + CACHE_TTL_MS });
  return name;
}
