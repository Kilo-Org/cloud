SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Retire legacy single-scope `uts.lookup_pat(bytea)` now that Stage 3 (`#14786`) is deployed in
-- production and all PAT lookups use `uts.lookup_pat_v2(bytea)` via `POST /internal/pats/lookup`.
DROP FUNCTION IF EXISTS uts.lookup_pat(bytea);
