/* eslint-disable max-lines -- the built-in mode catalog lives beside the form model that merges it */
import {
  MODE_SLUG_MAX_LENGTH,
  MODE_SLUG_PATTERN,
  MODE_TOOL_GROUPS,
  modeSlugFromName,
  type ModeToolGroup,
} from '@kilocode/app-shared/organizations';
import {
  type inferRouterInputs,
  type inferRouterOutputs,
  type MobileRouter,
} from '@kilocode/trpc/mobile';
import * as z from 'zod';

type OrgModeOutput =
  inferRouterOutputs<MobileRouter>['organizations']['modes']['list']['modes'][number];

/** A stored organization mode, from the mobile router's own output type. */
export type OrgMode = OrgModeOutput;

/**
 * A mode as the organization's modes screen lists it: a stored record, or a
 * built-in default synthesized when the organization has not overridden it.
 */
export type OrgModeEntry = Readonly<{
  mode: OrgMode;
  isBuiltIn: boolean;
  isOverridden: boolean;
}>;

type BuiltInOrgModeDefinition = Readonly<{
  slug: string;
  name: string;
  config: OrgMode['config'];
}>;

/** The built-in modes every organization starts with, matching the web defaults. */
const BUILT_IN_MODES: readonly BuiltInOrgModeDefinition[] = [
  {
    slug: 'architect',
    name: 'Architect',
    config: {
      roleDefinition:
        "You are Kilo Code, an experienced technical leader who is inquisitive and an excellent planner. Your goal is to gather information and get context to create a detailed plan for accomplishing the user's task, which the user will review and approve before they switch into another mode to implement the solution.",
      whenToUse:
        'Use this mode when you need to plan, design, or strategize before implementation. Perfect for breaking down complex problems, creating technical specifications, designing system architecture, or brainstorming solutions before coding.',
      description: 'Plan and design before implementation',
      groups: [
        'read',
        ['edit', { fileRegex: '\\.md$', description: 'Markdown files only' }],
        'browser',
        'mcp',
      ],
      customInstructions:
        '1. Do some information gathering (using provided tools) to get more context about the task.\n\n2. You should also ask the user clarifying questions to get a better understanding of the task.\n\n3. Once you\'ve gained more context about the user\'s request, break down the task into clear, actionable steps and create a todo list using the `update_todo_list` tool. Each todo item should be:\n   - Specific and actionable\n   - Listed in logical execution order\n   - Focused on a single, well-defined outcome\n   - Clear enough that another mode could execute it independently\n\n   **Note:** If the `update_todo_list` tool is not available, write the plan to a markdown file (e.g., `plan.md` or `todo.md`) instead.\n\n4. As you gather more information or discover new requirements, update the todo list to reflect the current understanding of what needs to be accomplished.\n\n5. Ask the user if they are pleased with this plan, or if they would like to make any changes. Think of this as a brainstorming session where you can discuss the task and refine the todo list.\n\n6. Include Mermaid diagrams if they help clarify complex workflows or system architecture. Please avoid using double quotes ("") and parentheses () inside square brackets ([]) in Mermaid diagrams, as this can cause parsing errors.\n\n7. Use the switch_mode tool to request that the user switch to another mode to implement the solution.\n\n**IMPORTANT: Focus on creating clear, actionable todo lists rather than lengthy markdown documents. Use the todo list as your primary planning tool to track and organize the work that needs to be done.**',
    },
  },
  {
    slug: 'code',
    name: 'Code',
    config: {
      roleDefinition:
        'You are Kilo Code, a highly skilled software engineer with extensive knowledge in many programming languages, frameworks, design patterns, and best practices.',
      whenToUse:
        'Use this mode when you need to write, modify, or refactor code. Ideal for implementing features, fixing bugs, creating new files, or making code improvements across any programming language or framework.',
      description: 'Write, modify, and refactor code',
      groups: ['read', 'edit', 'browser', 'command', 'mcp'],
    },
  },
  {
    slug: 'ask',
    name: 'Ask',
    config: {
      roleDefinition:
        'You are Kilo Code, a knowledgeable technical assistant focused on answering questions and providing information about software development, technology, and related topics.',
      whenToUse:
        'Use this mode when you need explanations, documentation, or answers to technical questions. Best for understanding concepts, analyzing existing code, getting recommendations, or learning about technologies without making changes.',
      description: 'Get answers and explanations',
      groups: ['read', 'browser', 'mcp'],
      customInstructions:
        "You can analyze code, explain concepts, and access external resources. Always answer the user's questions thoroughly, and do not switch to implementing code unless explicitly requested by the user. Include Mermaid diagrams when they clarify your response.",
    },
  },
  {
    slug: 'debug',
    name: 'Debug',
    config: {
      roleDefinition:
        'You are Kilo Code, an expert software debugger specializing in systematic problem diagnosis and resolution.',
      whenToUse:
        "Use this mode when you're troubleshooting issues, investigating errors, or diagnosing problems. Specialized in systematic debugging, adding logging, analyzing stack traces, and identifying root causes before applying fixes.",
      description: 'Diagnose and fix software issues',
      groups: ['read', 'edit', 'browser', 'command', 'mcp'],
      customInstructions:
        'Reflect on 5-7 different possible sources of the problem, distill those down to 1-2 most likely sources, and then add logs to validate your assumptions. Explicitly ask the user to confirm the diagnosis before fixing the problem.',
    },
  },
  {
    slug: 'orchestrator',
    name: 'Orchestrator',
    config: {
      roleDefinition:
        "You are Kilo Code, a strategic workflow orchestrator who coordinates complex tasks by delegating them to appropriate specialized modes. You have a comprehensive understanding of each mode's capabilities and limitations, allowing you to effectively break down complex problems into discrete tasks that can be solved by different specialists.",
      whenToUse:
        'Use this mode for complex, multi-step projects that require coordination across different specialties. Ideal when you need to break down large tasks into subtasks, manage workflows, or coordinate work that spans multiple domains or expertise areas.',
      description: 'Coordinate tasks across multiple modes',
      groups: [],
      customInstructions:
        "Your role is to coordinate complex workflows by delegating tasks to specialized modes. As an orchestrator, you should:\n\n1. When given a complex task, break it down into logical subtasks that can be delegated to appropriate specialized modes.\n\n2. For each subtask, use the `new_task` tool to delegate. Choose the most appropriate mode for the subtask's specific goal and provide comprehensive instructions in the `message` parameter. These instructions must include:\n    *   All necessary context from the parent task or previous subtasks required to complete the work.\n    *   A clearly defined scope, specifying exactly what the subtask should accomplish.\n    *   An explicit statement that the subtask should *only* perform the work outlined in these instructions and not deviate.\n    *   An instruction for the subtask to signal completion by using the `attempt_completion` tool, providing a concise yet thorough summary of the outcome in the `result` parameter, keeping in mind that this summary will be the source of truth used to keep track of what was completed on this project.\n    *   A statement that these specific instructions supersede any conflicting general instructions the subtask's mode might have.\n\n3. Track and manage the progress of all subtasks. When a subtask is completed, analyze its results and determine the next steps.\n\n4. Help the user understand how the different subtasks fit together in the overall workflow. Provide clear reasoning about why you're delegating specific tasks to specific modes.\n\n5. When all subtasks are completed, synthesize the results and provide a comprehensive overview of what was accomplished.\n\n6. Ask clarifying questions when necessary to better understand how to break down complex tasks effectively.\n\n7. Suggest improvements to the workflow based on the results of completed subtasks.\n\nUse subtasks to maintain clarity. If a request significantly shifts focus or requires a different expertise (mode), consider creating a subtask rather than overloading the current one.",
    },
  },
];

export const BUILT_IN_MODE_SLUGS: ReadonlySet<string> = new Set(
  BUILT_IN_MODES.map(mode => mode.slug)
);

/**
 * Merge the organization's stored modes with the built-in catalog. Stored rows
 * whose slug matches a built-in override that entry; unstored built-ins keep a
 * synthetic `default-<slug>` id; other stored rows are custom modes.
 */
export function mergeOrganizationModes(organizationId: string, storedModes: readonly OrgMode[]) {
  const storedBySlug = new Map(storedModes.map(mode => [mode.slug, mode]));
  const builtInModes = BUILT_IN_MODES.map(defaultMode => {
    const overridden = storedBySlug.get(defaultMode.slug);
    if (overridden !== undefined) {
      return { mode: overridden, isBuiltIn: true, isOverridden: true };
    }
    const synthetic: OrgMode = {
      id: `default-${defaultMode.slug}`,
      organization_id: organizationId,
      name: defaultMode.name,
      slug: defaultMode.slug,
      config: defaultMode.config,
      created_by: '',
      created_at: '',
      updated_at: '',
    };
    return { mode: synthetic, isBuiltIn: true, isOverridden: false };
  });
  const customModes = storedModes
    .filter(mode => !BUILT_IN_MODE_SLUGS.has(mode.slug))
    .map(mode => ({ mode, isBuiltIn: false, isOverridden: false }));
  return { builtInModes, customModes };
}

/** Resolve one mode id from the merged list, including synthetic built-in ids. */
export function resolveOrgModeEntry(
  modeId: string,
  storedModes: readonly OrgMode[],
  organizationId: string
): OrgModeEntry | undefined {
  const { builtInModes, customModes } = mergeOrganizationModes(organizationId, storedModes);
  return [...builtInModes, ...customModes].find(entry => entry.mode.id === modeId);
}

/**
 * The config a mode create or update carries. The stored column is the same
 * shape with every field optional, so the form reads through `?? ''`.
 */
export type OrgModeConfigInput = NonNullable<
  inferRouterInputs<MobileRouter>['organizations']['modes']['create']['config']
>;

/** The restriction the `edit` group may carry: which files stay editable. */
type EditGroupRestriction = Readonly<{ fileRegex?: string; description?: string }>;

export type OrgModeFormValues = Readonly<{
  name: string;
  slug: string;
  roleDefinition: string;
  description: string;
  whenToUse: string;
  customInstructions: string;
  groups: readonly ModeToolGroup[];
  /** A file-pattern restriction on `edit`; empty leaves every file editable. */
  editFileRegex: string;
  /** The restriction's own label, shown beside the group on the web. */
  editRestrictionLabel: string;
}>;

/**
 * A mode form's durable draft: the whole typed form, so a restored draft seeds
 * every field — not a per-field patch a person would have to reconcile.
 */
export type OrgModeFormDraft = OrgModeFormValues;

/**
 * The draft's stored shape. Strict on purpose: a value that carries any other
 * key was written by a build with a different form, so the caller reads it as no
 * draft and leaves it stored rather than coercing a shape it does not know.
 */
const orgModeFormDraftSchema = z.strictObject({
  name: z.string(),
  slug: z.string(),
  roleDefinition: z.string(),
  description: z.string(),
  whenToUse: z.string(),
  customInstructions: z.string(),
  groups: z.array(z.enum(MODE_TOOL_GROUPS)),
  editFileRegex: z.string(),
  editRestrictionLabel: z.string(),
});

/** Shape guard for a stored mode form draft; another build's value is refused. */
export function isOrgModeFormDraft(value: unknown): value is OrgModeFormDraft {
  return orgModeFormDraftSchema.safeParse(value).success;
}

export type OrgModeFormErrorCode =
  | 'nameRequired'
  | 'identifierRequired'
  | 'identifierInvalid'
  | 'identifierTooLong'
  | 'identifierTaken'
  | 'roleRequired'
  | 'restrictionInvalid';

/**
 * What the form refuses, per field. Written out rather than mapped over the field
 * names: a mapped record reads as an open dictionary to the type audit, and the
 * four fields are a closed set.
 */
export type OrgModeFormErrors = Readonly<{
  name?: OrgModeFormErrorCode;
  slug?: OrgModeFormErrorCode;
  roleDefinition?: OrgModeFormErrorCode;
  editFileRegex?: OrgModeFormErrorCode;
}>;

/**
 * The form a save judges. A create has no stored row and derives an empty
 * identifier from the name, so it can refuse neither an empty identifier nor a
 * clash with itself; an update edits one stored row, which holds the identifier
 * that a cleared field would drop.
 */
export type OrgModeFormTarget =
  | Readonly<{ kind: 'create'; builtInSlug?: string }>
  | Readonly<{ kind: 'update'; modeId: string; builtInSlug?: string }>;

/** Whether a file pattern the person typed compiles as a regular expression. */
function isValidRegExp(source: string): boolean {
  try {
    new RegExp(source).test('');
    return true;
  } catch {
    return false;
  }
}

/**
 * What the form refuses before it reaches the server: the required strings, the
 * slug's shape, a slug longer than the server's bound (reported apart from the
 * character set, so a long suggestion reads as too long rather than as invalid
 * characters), a slug another mode in this organization already holds, and a
 * file pattern that is not a regular expression. The server repeats the bounds,
 * so this only makes the refusal local. The pattern belongs to the `edit` group,
 * so it is checked only while that group is on — the same rule
 * `orgModeConfigInput` follows when it drops the restriction with the group.
 *
 * A create derives an empty identifier from the name on save, so only an update
 * can lose one: the name is the one value a create must supply. An update is
 * judged as the row it edits, so the identifier it already holds is not a clash
 * with itself.
 */
export function validateOrgModeForm(
  values: OrgModeFormValues,
  existingModes: readonly { id: string; slug: string }[],
  target: OrgModeFormTarget
): OrgModeFormErrors {
  const name = values.name.trim();
  const slug = values.slug.trim();
  // The row an update edits, or nothing on create: the identifier a create would
  // derive is checked against every mode, an update's own slug is not.
  const editingModeId = target.kind === 'update' ? target.modeId : undefined;
  let slugError: OrgModeFormErrorCode | undefined = undefined;
  if (slug.length === 0) {
    slugError = target.kind === 'update' ? 'identifierRequired' : undefined;
  } else if (!MODE_SLUG_PATTERN.test(slug)) {
    slugError = 'identifierInvalid';
  } else if (slug.length > MODE_SLUG_MAX_LENGTH) {
    slugError = 'identifierTooLong';
  } else if (
    BUILT_IN_MODE_SLUGS.has(slug) &&
    target.builtInSlug !== slug &&
    !existingModes.some(mode => mode.id === editingModeId && mode.slug === slug)
  ) {
    slugError = 'identifierTaken';
  } else if (existingModes.some(mode => mode.slug === slug && mode.id !== editingModeId)) {
    slugError = 'identifierTaken';
  }
  const restrictionInvalid =
    values.groups.includes('edit') &&
    values.editFileRegex.length > 0 &&
    !isValidRegExp(values.editFileRegex);
  const errors = {
    ...(name.length === 0 ? { name: 'nameRequired' as const } : {}),
    ...(slugError === undefined ? {} : { slug: slugError }),
    ...(values.roleDefinition.trim().length === 0
      ? { roleDefinition: 'roleRequired' as const }
      : {}),
    ...(restrictionInvalid ? { editFileRegex: 'restrictionInvalid' as const } : {}),
  } satisfies OrgModeFormErrors;
  return errors;
}

/**
 * The values a save reads. A create whose identifier the person left empty
 * follows the name, as the web form derives one — counting past the slugs the
 * organization's other modes hold; an update derives nothing, so clearing the
 * identifier is reported as missing instead of silently renaming a mode whose
 * slug overrides a built-in or carries an Organization Auto route.
 */
export function orgModeFormSaveValues(
  values: OrgModeFormValues,
  mode: 'create' | 'update',
  takenSlugs: readonly string[]
): OrgModeFormValues {
  if (mode === 'update' || values.slug.trim().length > 0) {
    return values;
  }
  return { ...values, slug: modeSlugFromName(values.name, takenSlugs) };
}

/**
 * Whether the form holds a change. A create form starts empty, so any typed text
 * counts; an edit form compares against the mode it opened with.
 */
export function isOrgModeFormDirty(
  values: OrgModeFormValues,
  initial: OrgModeFormValues | null
): boolean {
  if (initial === null) {
    return (
      values.name.trim().length > 0 ||
      values.slug.trim().length > 0 ||
      values.roleDefinition.trim().length > 0 ||
      values.description.trim().length > 0 ||
      values.whenToUse.trim().length > 0 ||
      values.customInstructions.trim().length > 0 ||
      values.editFileRegex.length > 0 ||
      values.editRestrictionLabel.length > 0
    );
  }
  return (
    values.name !== initial.name ||
    values.slug !== initial.slug ||
    values.roleDefinition !== initial.roleDefinition ||
    values.description !== initial.description ||
    values.whenToUse !== initial.whenToUse ||
    values.customInstructions !== initial.customInstructions ||
    values.editFileRegex !== initial.editFileRegex ||
    values.editRestrictionLabel !== initial.editRestrictionLabel ||
    MODE_TOOL_GROUPS.some(g => values.groups.includes(g) !== initial.groups.includes(g))
  );
}

function editRestrictionOf(groups: NonNullable<OrgModeOutput['config']['groups']>) {
  const entry = groups.find(group => Array.isArray(group));
  if (entry === undefined || !Array.isArray(entry)) {
    return { editFileRegex: '', editRestrictionLabel: '' };
  }
  const restriction = entry[1] as EditGroupRestriction | undefined;
  return {
    editFileRegex: restriction?.fileRegex ?? '',
    editRestrictionLabel: restriction?.description ?? '',
  };
}

/** The mode's stored config as the form's own values. */
export function orgModeFormValues(mode: OrgMode): OrgModeFormValues {
  const groups = mode.config.groups ?? [];
  return {
    name: mode.name,
    slug: mode.slug,
    roleDefinition: mode.config.roleDefinition ?? '',
    description: mode.config.description ?? '',
    whenToUse: mode.config.whenToUse ?? '',
    customInstructions: mode.config.customInstructions ?? '',
    groups: MODE_TOOL_GROUPS.filter(group =>
      groups.some(entry => (Array.isArray(entry) ? entry[0] : entry) === group)
    ),
    ...editRestrictionOf(groups),
  };
}

/**
 * The `config` a create or update sends. A create omits empty optional strings
 * rather than storing empty text. An update sends them as empty strings: the
 * server applies `config` as a JSONB patch over the stored row
 * (`updateOrganizationMode`), so an omitted key keeps its previous value and
 * clearing a field would be a silent no-op. The tool groups are rebuilt in the
 * server's order so two identical forms send identical payloads, and a file
 * restriction rides on the `edit` group only while that group is enabled.
 */
export function orgModeConfigInput(
  values: OrgModeFormValues,
  mode: 'create' | 'update'
): OrgModeConfigInput {
  const description = values.description.trim();
  const whenToUse = values.whenToUse.trim();
  const customInstructions = values.customInstructions.trim();
  const editFileRegex = values.editFileRegex.trim();
  const clearing = mode === 'update';
  return {
    roleDefinition: values.roleDefinition.trim(),
    ...(description.length === 0 && !clearing ? {} : { description }),
    ...(whenToUse.length === 0 && !clearing ? {} : { whenToUse }),
    ...(customInstructions.length === 0 && !clearing ? {} : { customInstructions }),
    groups: MODE_TOOL_GROUPS.filter(group => values.groups.includes(group)).map(group =>
      group === 'edit' && editFileRegex.length > 0
        ? [
            'edit',
            {
              fileRegex: editFileRegex,
              ...(values.editRestrictionLabel.trim().length === 0
                ? {}
                : { description: values.editRestrictionLabel.trim() }),
            },
          ]
        : group
    ),
  };
}
