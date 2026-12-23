# Exhaustive Cloudflare Hyperdrive configs across account e115e769bcdd4c3d66af59d3332cb394 (13 live configs).
# Origin passwords stay in Infisical/Supabase and are NEVER stored in git or tfstate
# (`ignore_changes = [origin]` protects live credentials while adopting all configs under prevent_destroy).

locals {
  hyperdrive_configs = {
    customer_support_automation = {
      id                      = "7d1b39d7763f45858ad20f47fd3f12a9"
      name                    = "customer-support-automation"
      host                    = "db.izbbsanzmrrgyojdoivj.supabase.co"
      port                    = 6543
      user                    = "postgres"
      caching_disabled        = false
      origin_connection_limit = 60
    }
    internal_read_proxy_db_prod = {
      id                      = "001d353b5f8241fa888b66056e674db1"
      name                    = "internal-read-proxy-db-prod"
      host                    = "db.nfgbhsncmleckmvzblyn-rr-eu-central-1-zoxpu.supabase.co"
      port                    = 5432
      user                    = "kilocode_internal_read_proxy"
      caching_disabled        = true
      origin_connection_limit = 5
    }
    kilo_supabase_production = {
      id                      = "624ec80650dd414199349f4e217ddb10"
      name                    = "kilo-supabase-production"
      host                    = "db.nfgbhsncmleckmvzblyn.supabase.co"
      port                    = 6543
      user                    = "kilocode_worker"
      caching_disabled        = false
      origin_connection_limit = 100
    }
    kilo_supabase_production_replica_us_west = {
      id                      = "bcc8d2f3a24f4929b5ee91cf77b1c5fa"
      name                    = "kilo-supabase-production-replica-us-west"
      host                    = "db.nfgbhsncmleckmvzblyn-rr-us-west-1-drobh.supabase.co"
      port                    = 6543
      user                    = "kilocode_worker"
      caching_disabled        = false
      origin_connection_limit = 60
    }
    kilo_supabase_snowflake_export = {
      id                      = "c57c7ffa100a424398162dd502bdddce"
      name                    = "kilo-supabase-snowflake-export"
      host                    = "db.jlhdpyvrchxdmzkkgady.supabase.co"
      port                    = 6543
      user                    = "postgres"
      caching_disabled        = false
      origin_connection_limit = 60
    }
    session_sync_production = {
      id                      = "2dd5d842a72e432c96b83f8757585ddc"
      name                    = "session-sync-production"
      host                    = "db.nfgbhsncmleckmvzblyn.supabase.co"
      port                    = 5432
      user                    = "session_sync_reader"
      caching_disabled        = true
      origin_connection_limit = 60
    }
    sts_db_mig_lease_app_prod = {
      id                      = "056a6c0e765b4c63a178f0c4ad158919"
      name                    = "sts-db-mig-lease-app-prod"
      host                    = "db.nfgbhsncmleckmvzblyn.supabase.co"
      port                    = 5432
      user                    = "kilo_lease_issuer"
      caching_disabled        = true
      origin_connection_limit = 5
    }
    sts_db_mig_lease_uts_prod = {
      id                      = "26c50e34568049259371cc392a280f90"
      name                    = "sts-db-mig-lease-uts-prod"
      host                    = "db.ngggrkxdmuyzmfcuopql.supabase.co"
      port                    = 5432
      user                    = "kilo_lease_issuer"
      caching_disabled        = true
      origin_connection_limit = 5
    }
    uts_production_import = {
      id                      = "2aae2941dad84879ba75a7a03057c718"
      name                    = "uts-production-import"
      host                    = "db.ngggrkxdmuyzmfcuopql.supabase.co"
      port                    = 5432
      user                    = "uts_import"
      caching_disabled        = true
      origin_connection_limit = 56
    }
    uts_production_kid_revoker = {
      id                      = "124aebc4100a4237a10ecdb44ff70264"
      name                    = "uts-production-kid-revoker"
      host                    = "db.ngggrkxdmuyzmfcuopql.supabase.co"
      port                    = 5432
      user                    = "uts_kid_revoker_a"
      caching_disabled        = true
      origin_connection_limit = 60
    }
    uts_production_mint = {
      id                      = "314ea5eee7314e09b59728ff5453e9d9"
      name                    = "uts-production-mint"
      host                    = "db.ngggrkxdmuyzmfcuopql.supabase.co"
      port                    = 5432
      user                    = "uts_app_a"
      caching_disabled        = true
      origin_connection_limit = 56
    }
    uts_production_pat = {
      id                      = "f041609cd77043d7b81bdd9265f46cec"
      name                    = "uts-production-pat"
      host                    = "db.ngggrkxdmuyzmfcuopql.supabase.co"
      port                    = 5432
      user                    = "uts_pat_a"
      caching_disabled        = true
      origin_connection_limit = 32
    }
    uts_production_replica = {
      id                      = "4194e3ece2b442e381ec6d82f9bc0dcf"
      name                    = "uts-production-replica"
      host                    = "db.ngggrkxdmuyzmfcuopql-rr-eu-west-1-zjqce.supabase.co"
      port                    = 5432
      user                    = "uts_reader_a"
      caching_disabled        = true
      origin_connection_limit = 5
    }
  }
}

import {
  for_each = local.hyperdrive_configs
  to       = cloudflare_hyperdrive_config.all[each.key]
  id       = "${var.cloudflare_account_id}/${each.value.id}"
}

resource "cloudflare_hyperdrive_config" "all" {
  for_each                = local.hyperdrive_configs
  account_id              = var.cloudflare_account_id
  name                    = each.value.name
  origin_connection_limit = each.value.origin_connection_limit

  caching = {
    disabled = each.value.caching_disabled
  }

  origin = {
    database = "postgres"
    host     = each.value.host
    port     = each.value.port
    scheme   = "postgres"
    user     = each.value.user
  }

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [origin, mtls]
  }
}
