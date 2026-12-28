---
name: system-prompt-kind
description: Updates or reviews the system prompt client classifier (`system_prompt_kind`, `classifySystemPrompt` in `packages/web-shared/src/lib/ai-gateway/system-prompt-kind.ts`). Use when adding a client kind, refreshing client prompt signals, investigating a misclassified or null `system_prompt_kind`, or changing how Kilo and OpenClaw requests are detected without a feature header.
---

# System prompt kind

`classifySystemPrompt` guesses which client sent a request from its system prompt. The result is
stored as `system_prompt_kind` on `microdollar_usage_metadata` (through a lookup table) and drives
`determineFallbackFeature`, which treats `kilo` and `openclaw` prompts as non-`direct-gateway`
traffic. Prompts change between releases and users can replace them, so the result is a best
guess, and null when no client clearly matches.

## How matching works

- The prompt is truncated to 256 KiB, lowercased, whitespace-collapsed to single spaces, and curly
  apostrophes become `'`. Write every phrase in `SIGNALS` in that form.
- Each kind has `identity` phrases, which name the client (score 3, enough on their own), and
  `markers`, which only that client sends (1 each; two are needed without an identity match).
- When several kinds score at least 2, kinds listed under a matching kind in `DOMINATES` are
  dropped. The highest remaining score wins; a tie returns null.
- The classified text is every system prompt block joined with newlines: `system` and
  `developer` messages for Chat Completions, every `system` block for Messages,
  `instructions` plus `system` and `developer` input items for Responses, and the
  `systemInstruction` parts for Gemini `generateContent`. A phrase from a later
  block, such as a runtime note appended after a prepended Claude Code identity line, counts.
  User messages and injected user-role context never count.
- Callers (all in `packages/web-shared/src/lib/ai-gateway/`): `processUsage.ts` (Chat
  Completions), `processUsage.messages.ts`, `processUsage.responses.ts`,
  `processUsage.generateContent.ts`, and `createRequestPromptInfoResolver` /
  `extractSystemPromptKind` in `extractPromptInfo.ts`.

## Choosing clients

Pick clients by real traffic, not only coding agents. These leaderboards list the most-used apps,
including chat apps, personal assistants, roleplay, writing and agent frameworks:

- https://openrouter.ai/apps (fetch the Markdown twin, https://openrouter.ai/apps.md; the
  rankings page itself no longer lists apps)
- https://vercel.com/ai-gateway/leaderboards/apps

Skip:

- Gateways and proxies such as Portkey, which forward their callers' prompts and add none.
- Frameworks such as LangChain, whose prompts are written by each app built on them.
- Chat frontends such as Open WebUI and SillyTavern, unless they inject fixed text of their own
  into the system prompt by default.
- Closed-source apps with no published or reliably captured prompt.

## Sourcing phrases

1. Take phrases from the client's actual prompt source, in this order of preference: its public
   repository (pin the commit), its published package (pin the version, for example with
   `npm pack <name>` in a `mktemp -d "$TMPDIR/kilo2/<task>.XXXX"` directory), then collections of
   captured prompts. Never guess or paraphrase a phrase. Leave a client out when no reliable
   source exists.
2. Prefer an identity sentence that names the product, ending at a delimiter so a longer name
   does not match (`you are kilo,`, not `you are kilo`).
3. Add markers that only that client sends: its docs URL, config directory, unique tool names or
   unique section headings. Avoid text shared through forks and conventions, such as
   `<available_skills>`, Cline-style `TOOL USE` sections, `AGENTS.md` references or generic
   assistant openings. Do not use email addresses: `email-literal-guardrail.test.ts` rejects
   email literals in production source.
4. For closed-source clients, `npm pack` the package. Claude Code's prompts are in the native
   binary of its platform package (`@anthropic-ai/claude-code-<platform>`, about 300 MB), not in
   the wrapper package; search it with a script, since `grep` with long patterns is very slow.
5. Check every new phrase against the other clients' prompts, especially forks (Kilo and
   opencode, Kilo legacy, Roo and Cline, omp and pi).

## Refreshing existing kinds

For each kind, search the current release (repository head or latest package) for every phrase,
after lowercasing and joining `\`-continued template lines. Also list the client's current
`You are ...` openings and check each one classifies. Report phrases that no longer appear, but
keep them. Add new phrases only for prompt variants that no current phrase matches, such as a new
subagent or product prompt.

## Editing the classifier

- Clients rewrite their prompts often and older versions stay in use. Keep old phrases next to
  new ones; never replace or remove a phrase only because the latest release dropped it.
- When a client embeds another client's text (a fork, or the Claude Code identity line that
  clients signed in with a Claude subscription prepend), add the relationship to `DOMINATES`.
- Kinds are additive. The database column and the usage wire field are plain text, so a new kind
  needs no migration and never makes an older usage ingest reject the record. Only append to
  `SYSTEM_PROMPT_KINDS`; never rename or remove a stored kind.
- A change to `kilo` or `openclaw` signals also changes `determineFallbackFeature`; update
  `determineFallbackFeature.test.ts` when it does.

## Tests

In `system-prompt-kind.test.ts`, add a short verbatim excerpt of each new prompt variant to
`prompts` with its expected kind, and a null case for any near miss (a fork, a lookalike name, or
a single weak marker). The web Jest setup needs the test database even for these pure tests, so
run `pnpm test:db` first if it is not up, then:

```bash
pnpm --filter web exec jest ../../packages/web-shared/src/lib/ai-gateway/system-prompt-kind.test.ts ../../packages/web-shared/src/lib/ai-gateway/determineFallbackFeature.test.ts
```

## Pull request

List each added or changed kind with its client, prompt source link (pinned commit or package
version) and example signals, and the clients considered but skipped with the reason.
