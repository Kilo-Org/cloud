# Security Reviews - Phase 1 Implementation

## Overview

This module implements the first phase of the agentic security reviews feature:

1. **Dependabot API integration** (query-based) for repositories with Dependabot enabled
2. **Full alert sync** including open, fixed, and dismissed alerts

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
src/lib/security-reviews/
├── README.md                 # This file
├── core/
│   └── types.ts              # TypeScript types, SLA helpers
├── db/
│   ├── security-findings.ts  # CRUD for security_findings table
│   └── security-config.ts    # Wrapper for agent_configs (SLA settings)
├── github/
│   ├── dependabot-api.ts     # Fetch Dependabot alerts from GitHub API
│   └── permissions.ts        # Check GitHub App permissions
├── parsers/
│   ├── dependabot-parser.ts  # Parse Dependabot API response
│   └── dependabot-parser.test.ts
└── services/
    └── sync-service.ts       # Orchestrate sync operations
```

---

## Key Components

### 1. Types (`core/types.ts`)

- `SecurityReviewOwner` - Owner type (user or organization)
- `SecurityReviewAgentConfig` - SLA configuration stored in `agent_configs`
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

- `getSecurityReviewConfig()` - Get SLA config from `agent_configs`
- `upsertSecurityReviewConfig()` - Save SLA config
- `setSecurityReviewEnabled()` - Enable/disable security reviews
- `getSecurityReviewConfigWithStatus()` - Get config with enabled status

### 3. GitHub Integration

#### `github/dependabot-api.ts`

- `fetchAllDependabotAlerts()` - Fetch ALL alerts (open, fixed, dismissed) with pagination
- Uses `@octokit/rest` with installation token authentication

#### `github/permissions.ts`

- `hasSecurityReviewPermissions()` - Check if integration has `vulnerability_alerts` permission
- `getReauthorizeUrl()` - Generate URL to re-authorize GitHub App

### 4. Parsers

#### `parsers/dependabot-parser.ts`

- `parseDependabotAlert()` - Convert single Dependabot alert to `ParsedSecurityFinding`
- `parseDependabotAlerts()` - Convert array of alerts
- Maps Dependabot states to our status: `open` → `open`, `fixed` → `fixed`, `dismissed`/`auto_dismissed` → `ignored`

### 5. Sync Service (`services/sync-service.ts`)

- `syncDependabotAlertsForRepo()` - Sync alerts for a single repository
- `syncAllReposForOwner()` - Sync all repos for an owner
- `getEnabledSecurityReviewConfigs()` - Get all enabled configs with integrations
- `runFullSync()` - Full sync for all enabled configurations (used by cron)

---

## API Endpoints

### tRPC Router (`src/routers/security-reviews-router.ts`)

| Procedure | Type | Description |
|---|---|---|
| `getPermissionStatus` | Query | Check if GitHub App has `vulnerability_alerts` permission |
| `getConfig` | Query | Get SLA configuration |
| `saveConfig` | Mutation | Save SLA configuration |
| `setEnabled` | Mutation | Enable/disable security reviews |
| `listFindings` | Query | List findings with filters |
| `getFinding` | Query | Get single finding by ID |
| `getStats` | Query | Get summary statistics |
| `triggerSync` | Mutation | **Manual trigger** to sync a specific repository |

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
await trpc.securityReviews.triggerSync.mutate({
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

### LLM Analysis (Phase 2)

Add AI-powered analysis:

- Relevance assessment
- Exploitability analysis
- Suggested fixes
