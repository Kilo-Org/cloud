import { clearUserAgentNameCache, getUserAgentName } from './user-agent';

describe('getUserAgentName', () => {
  beforeEach(() => {
    clearUserAgentNameCache();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    clearUserAgentNameCache();
  });

  it.each([
    null,
    undefined,
    '',
    ' \t\n ',
    '()',
    '///',
    '123/4',
    '<oversized>',
    'https://example.test/',
  ])('returns Unknown for missing or unusable input %s', input => {
    expect(getUserAgentName(input)).toBe('Unknown');
  });

  it.each([
    ['Kilo-Code/1.2.3 ai-sdk/provider-utils/1 runtime/bun/1', 'Kilo Code'],
    ['kilocode/5.0', 'Kilo Code'],
    ['kilo/latest/1.2.3/cli', 'Kilo CLI'],
    ['kilo2/v2/1.2.3/cli', 'Kilo CLI'],
    ['Kilo CLI 1.2.3', 'Kilo CLI'],
    ['kilo-cli/1.2.3', 'Kilo CLI'],
    ['kilo/1.2.3', 'Kilo'],
    ['opencode/latest/1.2.3/cli', 'OpenCode CLI'],
    ['opencode/latest/1.2.3/desktop', 'OpenCode Desktop'],
    ['opencode/1.2.3', 'OpenCode'],
    ['claude-cli/1.2.3', 'Claude Code'],
    ['Codex Desktop/1.2.3', 'Codex Desktop'],
    ['codex-tui/1.2.3', 'Codex CLI'],
    ['codex_cli_rs/1.2.3', 'Codex CLI'],
    ['codex_exec/1.2.3', 'Codex CLI'],
    ['codex_vscode/1.2.3', 'Codex for VS Code'],
    ['pi/1.2.3', 'Pi'],
    ['pi.dev/1.2.3', 'Pi'],
    ['omp/1.2.3', 'Oh My Pi'],
    ['kimi-code-cli/1.2.3', 'Kimi Code CLI'],
    ['KimiCLI/1.2.3', 'Kimi Code CLI'],
    ['Charm-Crush/1.2.3', 'Crush'],
    ['factory-cli/1.2.3', 'Droid CLI'],
    ['GitHubCopilotChat/1.2.3', 'GitHub Copilot Chat'],
    ['QwenCode/1.2.3', 'Qwen Code'],
    ['RooCode/1.2.3', 'Roo Code'],
    ['Cline/1.2.3', 'Cline'],
    ['antigravity/1.2.3', 'Antigravity'],
    ['antigravity/cli', 'Google Antigravity CLI'],
    ['deepseek-harness/1.2.3', 'DeepSeek Harness'],
    ['RikkaHub-Android/1.2.3', 'RikkaHub'],
    ['WorkBuddy/1.2.3', 'WorkBuddy'],
    ['CodeBuddy/1.2.3', 'CodeBuddy'],
    ['Zed/1.2.3', 'Zed'],
    ['CherryStudio/1.2.3', 'Cherry Studio'],
    ['LiteLLM/1.2.3', 'LiteLLM'],
    ['kilocode-cli/1.2.3 (comment; cli)', 'Kilo CLI'],
    ['AstrBot/1.2.3 Other/1.0', 'AstrBot'],
    ['AnythingLLM/1.2.3', 'AnythingLLM'],
    ['ChatWise/1.2.3', 'ChatWise'],
    ['iTerm2/1.2.3-nightly CFNetwork/1 Darwin/2', 'iTerm2'],
    ['WordPress/1.2; https://example.test', 'WordPress'],
    ['QwenPaw', 'QwenPaw'],
    ['ZCode/1.2.3 ai-sdk/provider-utils/1 runtime/node.js/24', 'ZCode'],
    ['g4f/1.2.3', 'g4f'],
  ])('recognizes app %s as %s', (input, expected) => {
    expect(getUserAgentName(input)).toBe(expected);
  });

  it.each([
    ['OpenAI/Python 1.2', 'OpenAI Python SDK'],
    ['AsyncOpenAI/Python/1.2', 'OpenAI Python SDK'],
    ['OpenAI/JS/1.2', 'OpenAI JavaScript SDK'],
    ['Anthropic/Python/1.2', 'Anthropic Python SDK'],
    ['Anthropic/JS/1.2', 'Anthropic JavaScript SDK'],
    ['ai/1.2.3', 'Vercel AI SDK'],
    ['ai-sdk/provider-utils/1.2.3', 'Vercel AI SDK'],
    ['ai-sdk-openai/1.2.3', 'Vercel AI SDK'],
    ['ai-sdk-openai-compatible/3.0 ai-sdk-provider-utils/5.0 node.js/24', 'Vercel AI SDK'],
    ['ai-sdk-agent/tool-loop ai/7.0 ai-sdk-provider-utils/5.0', 'Vercel AI SDK'],
    ['OpenAI/Go 1.2.3', 'OpenAI Go SDK'],
    ['OpenAIClientAsyncImpl/Java unknown', 'OpenAI Java SDK'],
    ['openai-python/1.0', 'OpenAI Python SDK'],
    ['openai-node/1.0', 'OpenAI JavaScript SDK'],
    ['Agents/Python 0.1.2', 'OpenAI Agents SDK'],
    ['A/JS 6.1.0', 'OpenAI JavaScript SDK'],
    ['nt/JS 4.0.0', 'OpenAI JavaScript SDK'],
    ['sa/JS 0.80.0', 'Anthropic JavaScript SDK'],
    ['langchainjs-openai/1.0.0 ((node/v24; linux; x64))', 'LangChain.js'],
    ['langchain4j-openai', 'LangChain4j'],
    ['spring-ai-openai', 'Spring AI'],
    ['python-requests/2.0', 'Python Requests'],
    ['Python/3.12 aiohttp/3.9', 'aiohttp'],
    ['Python-urllib/3.12', 'Python urllib'],
    ['python-httpx/0.27', 'HTTPX'],
    ['curl/8.0', 'curl'],
    ['node/22.0', 'Node.js'],
    ['undici/7.0', 'Undici'],
    ['Bun/1.0', 'Bun'],
    ['Deno/2.0', 'Deno'],
    ['okhttp/4.0', 'OkHttp'],
    ['Go-http-client/1.1', 'Go HTTP Client'],
    ['Java-http-client/21', 'Java HTTP Client'],
    ['axios/1.0', 'Axios'],
    ['GuzzleHttp/7.0', 'GuzzleHttp'],
    ['lua-resty-http/0.1', 'lua-resty-http'],
    ['node-fetch/3.0', 'node-fetch'],
    ['Dart/3.0', 'Dart'],
    ['CFNetwork/1.0 Darwin/2.0', 'CFNetwork'],
    ['Dalvik/2.1.0 (Linux; U; Android 15)', 'Dalvik'],
    ['ktor-client', 'Ktor'],
    ['ReactorNetty/1.0', 'Reactor Netty'],
    ['Apache-HttpClient/5.0 (Java/17)', 'Apache HttpClient'],
    ['fasthttp', 'fasthttp'],
    ['ureq/3.0', 'ureq'],
    ['reqwest/0.12', 'reqwest'],
    ['python-urllib3/2.0', 'urllib3'],
    ['Ruby', 'Ruby'],
    ['tauri-plugin-http/2.0', 'Tauri HTTP Plugin'],
  ])('recognizes SDK or runtime %s as %s', (input, expected) => {
    expect(getUserAgentName(input)).toBe(expected);
  });

  it.each([
    ['Mozilla/5.0 (platform) AppleWebKit/537 Chrome/130 Safari/537 Edg/130', 'Microsoft Edge'],
    ['Mozilla/5.0 Chrome/130 Safari/537 EdgA/130', 'Microsoft Edge'],
    ['Mozilla/5.0 CriOS/130 Safari/537 EdgiOS/130', 'Microsoft Edge'],
    ['Mozilla/5.0 Chrome/130 Safari/537 OPR/110', 'Opera'],
    ['Mozilla/5.0 Chrome/130 Safari/537 SamsungBrowser/25', 'Samsung Internet'],
    ['Mozilla/5.0 Chrome/130 Safari/537 HeadlessChrome/130', 'Headless Chrome'],
    ['Mozilla/5.0 Firefox/130', 'Firefox'],
    ['Mozilla/5.0 FxiOS/130 Safari/537', 'Firefox'],
    ['Mozilla/5.0 Chrome/130 Safari/537', 'Chrome'],
    ['Mozilla/5.0 CriOS/130 Safari/537', 'Chrome'],
    ['Mozilla/5.0 Version/17 Safari/605', 'Safari'],
    ['Mozilla/5.0 Chrome/130 Safari/537 Electron/30', 'Electron'],
    [
      'Mozilla/5.0 (KHTML, like Gecko) ExampleApp/1.0 Chrome/130 Electron/30 Safari/537',
      'Example App',
    ],
    ['Mozilla/5.0 (KHTML, like Gecko) xyz.example.app/1.0 Chrome/130 Electron/30', 'Example'],
    ['Zed/1.0 Chrome/130 Electron/30', 'Zed'],
    ['Mozilla/5.0', 'Unknown'],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605 Mobile/15E148',
      'Unknown',
    ],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Unknown'],
    ['Mozilla/5.0 (X11; Linux x86_64) example-gateway/1.0', 'Example Gateway'],
    ['Example%20App/1 CFNetwork/1 Darwin/2', 'Example App'],
    ['HomeTool/1.0 aiohttp/3.0 Python/3.12', 'Home Tool'],
    ['mastra/1.0 ai-sdk/openai-compatible/2.0 runtime/node.js/24', 'Mastra'],
    ['Kilo-Code/1.0 OpenAI/JS/1 node/22', 'Kilo Code'],
    ['node/22 ai-sdk-openai/1', 'Vercel AI SDK'],
  ])('prefers the specific client in %s', (input, expected) => {
    expect(getUserAgentName(input)).toBe(expected);
  });

  it.each([
    ['kilo-proxy/1.2.3', 'Kilo Proxy'],
    ['opencode-proxy/1.2.3', 'OpenCode Proxy'],
    ['OpenAIClientWrapper/1.0', 'OpenAI Client Wrapper'],
    ['GitHubHelper/1.0', 'GitHub Helper'],
    ['mcp-OpenCodeBridge/1.0', 'MCP OpenCode Bridge'],
    ['WindowsPowerShell/5.1', 'Windows PowerShell'],
    ['openclaw', 'OpenClaw'],
    ['ExampleMiniMaxCode/1.0', 'Example MiniMax Code'],
    ['MiniMaxCode', 'MiniMax Code'],
    ['example-crewai-js/1.0', 'Example CrewAI JS'],
    ['litellm-suite/2.0', 'LiteLLM Suite'],
    ['Next.js Middleware', 'Next.js'],
    ['example-gateway/1.0 Next.js/15.0', 'Example Gateway'],
    ['foo/JS 1.0.0', 'Foo'],
    ['bad%zz/1.0', 'Bad%zz'],
    ['kilo-proxy/1.2.3 ai-sdk/2.0', 'Kilo Proxy'],
    ['kilo-code-proxy/1.0', 'Kilo Code Proxy'],
    ['customTool/1.2.3 (Chrome/130; Cline/1.0)', 'Custom Tool'],
    ['customTool/1.2.3 https://example.test/Chrome/130', 'Custom Tool'],
    ['customTool/1.2.3 (comment (Kilo-Code/1) more)', 'Custom Tool'],
    ['qz4-sdk/1.2.3', 'Qz4 SDK'],
    ['n8n/1.2.3', 'n8n'],
    ['custom-ai-api-cli/1.2.3', 'Custom AI API CLI'],
    ['GPT4All/1.2.3', 'GPT4All'],
    ['9router/1.2.3', '9router'],
    ['SomeTool-v1.2.3-beta+build.42', 'Some Tool'],
    ['SomeTool-nightly/1.2.3', 'Some Tool'],
  ])('falls back conservatively for %s', (input, expected) => {
    expect(getUserAgentName(input)).toBe(expected);
  });

  it.each([
    [String.raw`customTool/1.2.3 (escaped \) Cline/1.0)`, 'Custom Tool'],
    [String.raw`customTool/1.2.3 (escaped \( Cline/1.0) Zed/1`, 'Zed'],
    [String.raw`customTool/1.2.3 (escaped \\) Cline/1.0`, 'Cline'],
    [String.raw`customTool/1.2.3 (outer (inner \) Cline/1) still comment)`, 'Custom Tool'],
    [String.raw`customTool/1.2.3 (outer (inner \() Cline/1)`, 'Custom Tool'],
    ['customTool/1.2.3 https://example.test/(info)Cline/1', 'Custom Tool'],
    ['customTool/1.2.3 HTTP://example.test/(info)Cline/1', 'Custom Tool'],
    ['https://example.test/(info)Cline/1', 'Unknown'],
    ['customTool/1.2.3 https://example.test/(unclosed Zed/1', 'Zed'],
    ['customTool/1.2.3(info)https://example.test/(info)Cline/1', 'Custom Tool'],
    ['customTool/1.2.3(info)Cline/1', 'Cline'],
    ['customTool/1.2.3(info)(more)Cline/1', 'Cline'],
  ])('handles comments and URLs without attributing incidental text in %s', (input, expected) => {
    expect(getUserAgentName(input)).toBe(expected);
  });

  it('is case-insensitive and ignores surrounding whitespace', () => {
    expect(getUserAgentName('  kIlO-cOdE/1.2.3  ')).toBe('Kilo Code');
  });

  it('is stable across channels, prereleases and builds', () => {
    for (const version of ['1.2.3', '2.0.0-beta.4+build.12', 'latest/9.1.0', 'v2/3.0.0']) {
      expect(getUserAgentName(`kilo/${version}/cli`)).toBe('Kilo CLI');
      expect(getUserAgentName(`customTool/${version}`)).toBe('Custom Tool');
    }
  });

  it('bounds its output for oversized input', () => {
    expect(getUserAgentName(`${'x'.repeat(5000)}/1.0`)).toHaveLength(80);
  });

  it.each(['\u00a0', '\u1680', '\u2003', '\u2028', '\u3000', '\ufeff'])(
    'treats unicode whitespace %j as a separator',
    whitespace => {
      expect(getUserAgentName(`${whitespace}Kilo-Code/1.2.3`)).toBe('Kilo Code');
      expect(getUserAgentName(`https://example.test/${whitespace}Kilo-Code/1.2.3`)).toBe(
        'Kilo Code'
      );
    }
  );

  it('scans long agent strings without per-character regex work', () => {
    const testSpy = jest.spyOn(RegExp.prototype, 'test');
    try {
      expect(getUserAgentName(`customTool/${'a'.repeat(4000)}`)).toBe('Custom Tool');
      expect(testSpy.mock.calls.length).toBeLessThan(64);
    } finally {
      testSpy.mockRestore();
    }
  });

  it('memoizes labels and invalidates them', () => {
    const sliceSpy = jest.spyOn(String.prototype, 'slice');
    try {
      const first = getUserAgentName('kilo-code/1.2.3');
      const afterFirst = sliceSpy.mock.calls.length;
      const second = getUserAgentName('kilo-code/1.2.3');
      const afterSecond = sliceSpy.mock.calls.length;
      expect(first).toBe('Kilo Code');
      expect(second).toBe('Kilo Code');
      expect(afterFirst).toBeGreaterThan(0);
      expect(afterSecond).toBe(afterFirst);

      clearUserAgentNameCache();
      getUserAgentName('kilo-code/1.2.3');
      expect(sliceSpy.mock.calls.length).toBeGreaterThan(afterSecond);
    } finally {
      sliceSpy.mockRestore();
    }
  });

  it('expires memoized labels after the TTL', () => {
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const sliceSpy = jest.spyOn(String.prototype, 'slice');
    try {
      getUserAgentName('kilo-code/1.2.3');
      const afterFirst = sliceSpy.mock.calls.length;
      getUserAgentName('kilo-code/1.2.3');
      expect(sliceSpy.mock.calls.length).toBe(afterFirst);

      now += 24 * 60 * 60 * 1000;
      getUserAgentName('kilo-code/1.2.3');
      expect(sliceSpy.mock.calls.length).toBeGreaterThan(afterFirst);
    } finally {
      sliceSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('evicts old labels when the cache is full', () => {
    for (let index = 0; index < 2000; index++) {
      getUserAgentName(`customTool${index}/1.0`);
    }
    const sliceSpy = jest.spyOn(String.prototype, 'slice');
    try {
      const before = sliceSpy.mock.calls.length;
      getUserAgentName('customTool0/1.0');
      const afterEvicted = sliceSpy.mock.calls.length;
      getUserAgentName('customTool1999/1.0');
      const afterCached = sliceSpy.mock.calls.length;
      expect(afterEvicted).toBeGreaterThan(before);
      expect(afterCached).toBe(afterEvicted);
    } finally {
      sliceSpy.mockRestore();
    }
  });
});
