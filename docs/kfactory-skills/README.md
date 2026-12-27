# KFactory published skills

These are versioned `SKILL.md` instructions for agents that operate KFactory through the
workspace-scoped `/api/kfactory` API. Behavior and permissions stay enforced on the server; skills
only explain how to use the API safely and faithfully.

| Skill | Version | Path | Purpose |
|:---|:---|:---|:---|
| `kfactory-planning` | 2 (`kfactory-planning@2`) | `kfactory-planning/SKILL.md` | Local planning, editing, resume and workflow coordination with pinned configuration revisions in a Personal or organization workspace. |

## Versioning and loading

- Each skill directory keeps a stable frontmatter `name` for configuration revisions (`skills:
  [{ name, text }]`). The skill version is recorded in frontmatter `version` and the
  `Skill version: kfactory-planning@<n>` line in the body. Update the version when instructions
  change in a way that affects stored evidence, and keep the previous published text available
  in git history.
- Load the skill with a local agent by copying the directory into the agent's skill location
  (for example `.kilo/skills/kfactory-planning/SKILL.md`), or store the same `SKILL.md` text in
  the selected configuration revision's `skills` array and read it back with the pinned
  configuration revision (`GET /api/kfactory/configurations/{configurationId}/revisions/{revisionId}`).
- Load the selected revision's `prompt`, `skills` and `workflow` together with a supported
  human credential and explicit workspace scope. Never paste credentials into prompts, skill text, files or chat.
- See [kfactory-local-planning.md](../kfactory-local-planning.md) for setup, the editable default
  prompt, workflow profile examples and reproducible API flows.
