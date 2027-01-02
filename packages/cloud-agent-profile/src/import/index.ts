/**
 * Browser-safe entry point for local config import. Owns bounded archive
 * decode, normalization, and semantic mapping against the intersection of the
 * profile storage contract and the runtime session contract.
 *
 * This module must not import drizzle-orm, @trpc/server, or the @kilocode/db
 * root entry point so the Next.js client bundle stays clean; only the pure
 * @kilocode/db/schema-types subpath is reachable through the shared validators.
 */
export {
  collectImportItems,
  type ImportCategory,
  type ImportedAgent,
  type ImportedInstruction,
  type ImportedKiloCommand,
  type ImportedSkill,
  type ImportIssue,
  type ImportIssueCode,
  type ImportIssueSeverity,
  type ImportItem,
  type ImportPreview,
  type ParsedLocalConfig,
} from './types';

export {
  EXCLUDED_ARCHIVE_DIRECTORIES,
  EXCLUDED_ARCHIVE_METADATA_PATTERNS,
  EXCLUDED_ARCHIVE_ROOT_FILES,
  isExcludedArchiveDirectoryName,
  isExcludedArchiveMetadataName,
} from './archive-exclusions';

export {
  decodeConfigArchive,
  decodeSkillBundleArchive,
  resolveConfigRoot,
  resolveSkillBundleRoot,
  ImportArchiveError,
  type ArchiveEntry,
  type DecodedConfigArchive,
  type ImportArchiveErrorCode,
} from './archive';

export {
  isImportArchiveWithinLimit,
  isImportEncodedWithinLimit,
  MAX_IMPORT_ARCHIVE_ENTRIES,
  MAX_IMPORT_ARCHIVE_EXPANDED_BYTES,
  MAX_IMPORT_ENCODED_LENGTH,
  MAX_IMPORT_ENTRY_EXPANDED_BYTES,
  MAX_IMPORT_INSTRUCTION_GLOB_LENGTH,
  MAX_IMPORT_INSTRUCTION_GLOB_WILDCARDS,
  MAX_IMPORT_INSTRUCTION_GLOBS,
  MAX_IMPORT_REQUEST_BODY_BYTES,
  MAX_IMPORT_ZIP_BYTES,
} from './limits';

export { CONFIG_ARCHIVE_FILE_NAME } from '@kilocode/app-shared/agent-profile';

export { parseLocalConfigArchive } from './parse';

export { LIMIT_UNIT, overLimitMessage, overTotalMessage } from '../contracts/limit-copy';

export {
  IMPORT_CATEGORIES,
  importItemId,
  selectImportItems,
  type ImportSelection,
  type SelectImportItemsResult,
} from './selection';

export {
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_SKILL_COMPANION_PATH_LENGTH,
  locateFrontmatterBlock,
  parseSkillFrontmatter,
  skillCompanionFileSegments,
  acceptedSkillCompanionFiles,
  skillCompanionFileIssues,
  type FrontmatterDelimiter,
  type FrontmatterBlock,
  type SkillCompanionFileSpec,
} from '@kilocode/app-shared/agent-profile';

export {
  instructionImportSchema,
  instructionNameForPath,
  instructionNameSchema,
  MAX_IMPORT_INSTRUCTION_LENGTH,
  MAX_IMPORT_INSTRUCTION_NAME_LENGTH,
  MAX_IMPORT_INSTRUCTIONS,
  RESERVED_INSTRUCTION_NAMES,
  slugifyInstructionName,
} from './instructions';

export {
  RUNTIME_BUILTIN_AGENT_SLUGS,
  RUNTIME_LIMITS,
  RuntimeAgentContractSchema,
  RuntimeAgentsContractSchema,
  RuntimeKiloCommandContractSchema,
  RuntimeKiloCommandsContractSchema,
  RuntimeSkillContractSchema,
  RuntimeSkillsContractSchema,
} from '@kilocode/app-shared/agent-profile';
