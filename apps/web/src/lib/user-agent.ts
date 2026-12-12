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
]);

const clientNames = new Map<string, string>([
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
  ['github', 'GitHub'],
  ['gpt', 'GPT'],
  ['http', 'HTTP'],
  ['js', 'JS'],
  ['llm', 'LLM'],
  ['mcp', 'MCP'],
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
]);

type Product = { name: string; path: string[] };

// Comments can contain arbitrary text or URLs; only top-level product tokens identify clients.
function getProducts(userAgent: string): Product[] {
  const input = userAgent.slice(0, 4096);
  const tokens: string[] = [];
  let token = '';
  let depth = 0;
  let escaped = false;
  let inUrl = false;
  const finishToken = () => {
    if (token) tokens.push(token);
    token = '';
  };

  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (inUrl) {
      if (!/\s/.test(char)) continue;
      inUrl = false;
    }
    if (depth > 0) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '(') depth++;
      else if (char === ')') depth--;
      continue;
    }
    // Skip the entire URL before interpreting parentheses as comments.
    if ((char === 'h' || char === 'H') && /^https?:\/\//i.test(input.slice(index, index + 8))) {
      token = '';
      inUrl = true;
      continue;
    }
    if (char === '(') {
      finishToken();
      depth = 1;
    } else if (/\s/.test(char)) {
      finishToken();
    } else {
      token += char;
    }
  }
  finishToken();

  return tokens
    .filter(token => /^[a-z0-9][a-z0-9._+%-]*(?:\/[^\s]*)?$/i.test(token))
    .map(token => {
      const [name, ...path] = token.split('/');
      return { name: decodeName(name), path };
    });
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
  const name = product.name.toLowerCase();
  const path = product.path.map(part => part.toLowerCase());
  const nextName = next?.name.toLowerCase();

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
  const name = product.name.toLowerCase();
  const language = sdkLanguages.get(product.path[0]?.toLowerCase() ?? '');
  if (name === 'ai' || name === 'ai-sdk' || name.startsWith('ai-sdk-')) return 'Vercel AI SDK';
  if (name === 'openai-python') return 'OpenAI Python SDK';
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

/** Returns a bounded, versionless best-effort name, without inferring from comments or URLs. */
export function getUserAgentName(userAgent: string | null | undefined): string {
  const products = getProducts(userAgent ?? '');
  for (const [index, product] of products.entries()) {
    const name = appName(product, products[index + 1]);
    if (name) return name;
  }

  const names = new Set(products.map(product => product.name.toLowerCase()));
  const nonBrowser = products.filter(product => !browserTokens.has(product.name.toLowerCase()));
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
    !clientNames.has(first.name.toLowerCase()) &&
    first.name.toLowerCase() !== 'python'
  ) {
    return fallbackName(first);
  }
  for (const [index, product] of nonBrowser.entries()) {
    const name = sdkName(product, nonBrowser[index + 1]);
    if (name) return name;
  }
  for (const product of nonBrowser) {
    const name = clientNames.get(product.name.toLowerCase());
    if (name) return name;
  }
  return fallbackName(first);
}
