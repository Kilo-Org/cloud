# Security Reviews

## Overview

This module implements the agentic security reviews feature:

1. **Dependabot API integration** (query-based) for repositories with Dependabot enabled
2. **Full alert sync** including open, fixed, and dismissed alerts
3. **LLM analysis pipeline** (triage, sandbox analysis, extraction, and remediation)

**Rationale**: Dependabot is the primary source because:

- It's already integrated with GitHub (our users' repositories)
- It provides real-time vulnerability tracking
- It's the source Vanta uses for SOC2 compliance
- Most GitHub repositories have Dependabot enabled by default

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                         Input Sources                               │
├─────────────────┬─────────────────┬─────────────────────────────────┤
│   Dependabot    │   pnpm audit    │  GitHub Issues (future)         │
│   (Phase 1) ✓   │   (Future)      │                                 │
└────────┬────────┴────────┬────────┴─────────────────────────────────┘
         │                 │
         ▼                 ▼
┌─────────────────────────────────────────────────────────────────────┐
│                    Finding Normalization Layer                       │
│         (Convert tool-specific output to SecurityFinding)            │
└─────────────────────────────┬───────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────────┐
│                         Database Layer                               │
│                      security_findings table                         │
└─────────────────────────────────────────────────────────────────────┘
```

---

## File Structure

```
src/lib/security-agent/
├── README.md                 # This file
├── core/
│   ├── constants.ts          # Shared constants
│   ├── enums.ts              # Shared enums
│   ├── error-display.ts
│   ├── schemas.ts            # Validation schemas
│   └── types.ts              # TypeScript types, SLA helpers
├── db/
│   ├── dashboard-stats.ts    # Dashboard aggregates
│   ├── security-analysis.ts  # Analysis reservations and state
│   ├── security-audit-report.ts
│   ├── security-commands.ts  # Security command/ledger records
│   ├── security-config.ts    # Wrapper for agent_configs (SLA settings)
│   ├── security-findings.ts  # CRUD for security_findings table
│   └── security-remediation.ts
├── github/
│   ├── dependabot-api.ts     # Fetch Dependabot alerts from GitHub API
│   └── permissions.ts        # Check GitHub App permissions
├── router/
│   └── shared-handlers.ts    # Shared tRPC procedure handlers
└── services/
    ├── audit-log-service.ts
    ├── auto-dismiss-service.ts
    ├── manual-analysis-client.ts
    ├── manual-dismiss-client.ts
    ├── manual-remediation-client.ts
    ├── manual-sync-client.ts
    ├── security-sync-worker-client.ts
    └── security-worker-request.ts
```

The scheduled sync worker lives in `services/security-sync/`. Dependabot alert
parsing (`parseDependabotAlert()`) lives in
`services/security-sync/src/sync.ts`. Automated LLM analysis is processed by the
`services/security-auto-analysis/` worker.

---

## Key Components

### 1. Types (`core/types.ts`)

- `SecurityReviewOwner` - Owner type (user or organization)
- `SecurityAgentConfig` - SLA and analysis configuration stored in `agent_configs`
- `ParsedSecurityFinding` - Normalized finding from any source
- `SyncResult` - Result of sync operations
- Helper functions: `getSlaForSeverity()`, `calculateSlaDueAt()`

### 2. Database Operations

#### `db/security-findings.ts`

- `upsertSecurityFinding()` - Insert or update a finding (upsert by source + source_id)
- `listSecurityFindings()` - Query findings with filters
- `getSecurityFindingById()` - Get single finding
- `getSecurityFindingsSummary()` - Aggregate stats by severity/status

#### `db/security-config.ts`

- `getSecurityAgentConfig()` - Get config from `agent_configs`
- `getSecurityAgentConfigWithStatus()` - Get config with enabled status
- `saveSecurityAgentConfigWithRevision()` - Save config with compare-and-set revision checks
- `setSecurityAgentEnabled()` - Enable/disable security reviews
- `isSecurityAgentEnabled()` - Check whether security reviews are enabled

### 3. GitHub Integration

#### `github/dependabot-api.ts`

- `checkDependabotAlertsAvailability()` - Probe whether Dependabot alerts are available per repository
- `classifyFetchAlertsError()` - Classify GitHub API error responses for alert availability checks
- `dismissDependabotAlert()` / `dismissDependabotAlertByRepositoryId()` - Dismiss alerts through cached installation tokens
- `invalidateDependabotDismissTokenCache()` - Clear cached dismissal clients
- Uses `@octokit/rest` with installation token authentication

#### `github/permissions.ts`

- `hasSecurityReviewPermissions()` - Check if integration has `vulnerability_alerts` permission
- `getReauthorizeUrl()` - Generate URL to re-authorize GitHub App

### 4. Dependabot Parsing (`services/security-sync/src/sync.ts`)

- `parseDependabotAlert()` - Convert a single Dependabot alert to `ParsedSecurityFinding`
- Maps Dependabot states to our status: `open` → `open`, `fixed` → `fixed`, `dismissed`/`auto_dismissed` → `ignored`

### 5. LLM Analysis

- `services/manual-analysis-client.ts` - Requests manual analysis through the security worker route
- `db/security-analysis.ts` - Analysis reservations, queue state, and persistence
- `services/security-auto-analysis/` - Worker that runs automated triage, sandbox analysis, extraction, and remediation callbacks

### 6. Sync Worker (`services/security-sync`)

- `syncOwner()` - Sync the configured repositories for an owner into findings
- Queue consumers handle manual sync and dismissal messages
- `scheduled()` dispatches sync messages and runs the notification sweep

---

## API Endpoints

### tRPC Routers

- `apps/web/src/routers/security-agent-router.ts` exposes the personal
  `securityAgent` namespace.
- `apps/web/src/routers/organizations/organization-security-agent-router.ts`
  exposes the organization `organizations.securityAgent` namespace.

Both routers expose the same procedures, with organization procedures taking an
`organizationId` input:

| Procedure | Type | Description |
|---|---|---|
| `trackUiInteraction` | Mutation | Record a UI interaction for tracking |
| `getPermissionStatus` | Query | Check if GitHub App has `vulnerability_alerts` permission |
| `getConfig` | Query | Get security agent configuration |
| `saveConfig` | Mutation | Save security agent configuration |
| `setEnabled` | Mutation | Enable/disable security reviews |
| `getRepositories` | Query | List repositories available for syncing |
| `getRepositoryCount` | Query | Count repositories available for syncing (`{ count, hasRepositories }`) |
| `listFindings` | Query | List findings with filters |
| `getAnalysisCapacity` | Query | Get analysis concurrency usage, limit, and active finding IDs; excluded from MCP (`mcpExcluded: true`) |
| `getFinding` | Query | Get single finding by ID |
| `getFindingStatuses` | Query | Get status, analysis status, and remediation status for finding IDs |
| `getStats` | Query | Get summary statistics |
| `getDashboardStats` | Query | Get dashboard statistics |
| `getLastSyncTime` | Query | Get the last sync time |
| `triggerSync` | Mutation | **Manual trigger** to sync a specific repository |
| `dismissFinding` | Mutation | Dismiss a finding |
| `startAnalysis` | Mutation | Start AI analysis for a finding |
| `startRemediation` | Mutation | Start remediation for a finding |
| `retryRemediation` | Mutation | Retry a failed remediation |
| `cancelRemediation` | Mutation | Cancel an in-progress remediation |
| `getAnalysis` | Query | Get finding analysis |
| `getCommandStatus` | Query | Get a command status |
| `getCommandStatuses` | Query | Get multiple command statuses |
| `listActiveCommands` | Query | List active security commands |
| `getOrphanedRepositories` | Query | List repositories with findings but no integration |
| `deleteFindingsByRepository` | Mutation | Delete findings for a repository |
| `getAutoDismissEligible` | Query | Count findings eligible for auto-dismiss |
| `autoDismissEligible` | Mutation | Auto-dismiss eligible findings |
| `getAuditReport` | Query | Generate a security audit report |

### Automated Sync Worker (`services/security-sync`)

- Cloudflare Worker configured in `services/security-sync/wrangler.jsonc`
- Cron `0 */6 * * *` dispatches sync messages for enabled owner configurations to the `security-sync-jobs` queue
- Cron `15 * * * *` runs the security notification sweep
- The `scheduled()` handler (dispatch and notification sweep) emits scheduled-job observability events; queue consumers do not

---

## Database Schema

### Table: `security_findings`

| Column | Type | Nullability | Description |
|---|---|---|---|
| `id` | UUID | NOT NULL | Primary key |
| `owned_by_organization_id` | UUID | Nullable | Organization owner, references `organizations.id` (`ON DELETE CASCADE`) |
| `owned_by_user_id` | TEXT | Nullable | User owner, references `kilocode_users.id` (`ON DELETE CASCADE`) |
| `platform_integration_id` | UUID | Nullable | Reference to `platform_integrations.id` (`ON DELETE SET NULL`) |
| `repo_full_name` | TEXT | NOT NULL | Repository full name (e.g., "owner/repo") |
| `provider_repository_id` | TEXT | Nullable | Immutable GitHub repository ID the finding was fetched through; null for older rows |
| `source` | TEXT | NOT NULL | Source type: `'dependabot'`, `'pnpm_audit'`, `'github_issue'` |
| `source_id` | TEXT | NOT NULL | Alert number from source |
| `severity` | TEXT | NOT NULL | `'critical'`, `'high'`, `'medium'`, `'low'` |
| `ghsa_id` | TEXT | Nullable | GitHub Security Advisory ID |
| `cve_id` | TEXT | Nullable | CVE ID |
| `package_name` | TEXT | NOT NULL | Vulnerable package name |
| `package_ecosystem` | TEXT | NOT NULL | Package ecosystem (`npm`, `pip`, etc.) |
| `vulnerable_version_range` | TEXT | Nullable | Affected versions |
| `patched_version` | TEXT | Nullable | Fixed version |
| `manifest_path` | TEXT | Nullable | Path to manifest file |
| `title` | TEXT | NOT NULL | Finding title |
| `description` | TEXT | Nullable | Full description |
| `status` | TEXT | NOT NULL | `'open'`, `'fixed'`, `'ignored'`; defaults to `'open'` |
| `ignored_reason` | TEXT | Nullable | Reason for dismissal |
| `ignored_by` | TEXT | Nullable | Actor who ignored the finding |
| `fixed_at` | TIMESTAMP | Nullable | When fixed |
| `sla_due_at` | TIMESTAMP | Nullable | SLA deadline |
| `dependabot_html_url` | TEXT | Nullable | Link to Dependabot alert |
| `cwe_ids` | TEXT[] | Nullable | CWE classifications |
| `cvss_score` | DECIMAL(3, 1) | Nullable | CVSS score (e.g., 9.8) |
| `dependency_scope` | TEXT | Nullable | `'development'` or `'runtime'` |
| `session_id` | TEXT | Nullable | Cloud agent session ID (`agent_xxx`) |
| `cli_session_id` | TEXT | Nullable | Kilo CLI session ID (`ses_xxx`) |
| `analysis_status` | TEXT | Nullable | `'pending'`, `'running'`, `'completed'`, or `'failed'` |
| `analysis_started_at` | TIMESTAMP | Nullable | When analysis started |
| `analysis_completed_at` | TIMESTAMP | Nullable | When analysis completed |
| `analysis_error` | TEXT | Nullable | Error message if analysis failed |
| `analysis` | JSONB | Nullable | LLM analysis result, populated when analysis completes |
| `raw_data` | JSONB | Nullable | Original API response for debugging/future use |
| `first_detected_at` | TIMESTAMP | NOT NULL | When first seen; defaults to `now()` |
| `last_synced_at` | TIMESTAMP | NOT NULL | Last sync time; defaults to `now()` |
| `created_at` | TIMESTAMP | NOT NULL | Row creation time; defaults to `now()` |
| `updated_at` | TIMESTAMP | NOT NULL | Last update time; defaults to `now()` |

**Constraints:**

- Owner-scoped source uniqueness (partial unique indexes):
  - `uq_security_findings_user_source` on `(owned_by_user_id, repo_full_name, source, source_id)` where `owned_by_user_id IS NOT NULL`
  - `uq_security_findings_org_source` on `(owned_by_organization_id, repo_full_name, source, source_id)` where `owned_by_organization_id IS NOT NULL`
- Repository-identity uniqueness (partial unique indexes keyed by the immutable repository ID):
  - `uq_security_findings_user_repository_source` on `(owned_by_user_id, provider_repository_id, source, source_id)` where `owned_by_user_id IS NOT NULL AND provider_repository_id IS NOT NULL`
  - `uq_security_findings_org_repository_source` on `(owned_by_organization_id, provider_repository_id, source, source_id)` where `owned_by_organization_id IS NOT NULL AND provider_repository_id IS NOT NULL`
- Check constraint `security_findings_owner_check`: exactly one of `owned_by_organization_id` or `owned_by_user_id` must be set

---

## SLA Configuration

Default SLAs stored in `agent_configs` table with `agent_type: 'security_scan'`:

| Severity | Default SLA (days) |
|---|---|
| Critical | 15 |
| High | 30 |
| Medium | 45 |
| Low | 90 |

---

## GitHub App Permissions

**Required permission**: `vulnerability_alerts: read`

When permission is missing:

1. UI shows "Security Reviews requires additional permissions"
2. Provides link to re-authorize: `https://github.com/apps/{app}/installations/{id}`

---

## Usage

### Manual Sync (from UI)

```typescript
// Trigger sync for a specific repository
await trpc.securityAgent.triggerSync.mutate({
  repoFullName: 'owner/repo',
});
```

### Enabling (from UI)

`setEnabled` persists the requested repository selection with a revisioned
compare-and-set and reports the result as `initialSync` /
`initialSyncAdmissionFailed`. An initial sync is submitted when the owner
transitions to enabled or when the effective repository set changes. The
submission is admitted through the `security` operation ledger under a
server-generated key derived from the owner and the committed config revision,
so one configuration revision produces at most one sync command; an enable that
matches the stored configuration returns without writing or submitting.

The enable flag belongs to this transition alone: `saveConfig` writes the
preferences and leaves the stored enabled state untouched, and a first settings
save inserts a disabled row. Only `setEnabled` passes the flag to the
compare-and-set write, so the permission check, the non-empty repository scope
and the initial sync above are the only way an owner becomes enabled.

### Automated Sync (cron)

The Cloudflare Worker in `services/security-sync` owns the scheduled sync path:

1. The `0 */6 * * *` cron selects enabled `security_scan` owner configurations (`agent_configs` with `platform = 'github'` and `is_enabled = true`)
2. It enqueues sync messages for each owner on the `security-sync-jobs` queue
3. Queue consumers sync each owner's repositories and record results through structured logs and security command/ledger transitions
4. The `15 * * * *` cron runs the security notification sweep

---

## State Mapping

| Dependabot State | Our Status |
|---|---|
| `open` | `open` |
| `fixed` | `fixed` |
| `dismissed` | `ignored` |
| `auto_dismissed` | `ignored` |

---

## Future Work

### pnpm Audit Fallback

For repositories without Dependabot:

- Create `parsers/pnpm-audit-parser.ts`
- Integrate with cloud agent to run `pnpm audit --json`
- Add `security_scans` table to track scan executions

### Webhook Integration

For real-time updates, subscribe to `dependabot_alert` webhooks:

- Add event subscription in GitHub App settings
- Add webhook handler
- Process events: `created`, `dismissed`, `fixed`, `reintroduced`, `reopened`

