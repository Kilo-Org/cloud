# Import-only Supabase project settings across all 4 Kilo Supabase projects.
# Postgres schema, tables, RLS, and role grants remain sole-owned by Drizzle
# (`packages/db/src/migrations/`).

locals {
  supabase_projects = {
    prod_primary     = "nfgbhsncmleckmvzblyn"
    prod_identity    = "ngggrkxdmuyzmfcuopql"
    staging_primary  = "izbbsanzmrrgyojdoivj"
    staging_identity = "jlhdpyvrchxdmzkkgady"
  }
}

import {
  for_each = local.supabase_projects
  to       = supabase_settings.all[each.key]
  id       = each.value
}

resource "supabase_settings" "all" {
  for_each    = local.supabase_projects
  project_ref = each.value

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}
