# Cloudflare mTLS CA certificate (`supabase-ca`) referenced by 9 Hyperdrive configs.
# Imported with `prevent_destroy = true` and `ignore_changes = all` so PEM byte-normalization
# never triggers a replacement on live Hyperdrive mTLS bindings.

import {
  to = cloudflare_mtls_certificate.supabase_ca
  id = "${var.cloudflare_account_id}/2fb20fa1-8d03-4353-b2bc-53da8f4c127d"
}

resource "cloudflare_mtls_certificate" "supabase_ca" {
  account_id   = var.cloudflare_account_id
  ca           = true
  name         = "supabase-ca"
  certificates = file("${path.module}/../services/uts/scripts/ca-bundle.pem")

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}
