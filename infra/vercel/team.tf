# Team settings and the Blob stores that the team owns.

import {
  to = vercel_team_config.kilocode
  id = var.vercel_team_id
}

resource "vercel_team_config" "kilocode" {
  id   = var.vercel_team_id
  name = "Kilo Code"
  slug = "kilocode"

  remote_caching = {
    enabled = true
  }

  saml = {
    enforced = true
  }

  lifecycle {
    prevent_destroy = true
    # Ignored like the access settings of every project; omitting it alone plans an update.
    ignore_changes = [default_deployment_protection]
  }
}

locals {
  blob_stores = {
    "kilocode-backend-blob" = {
      id     = "store_ffpAMNMfcBtxQeop"
      access = "public"
      region = "iad1"
    }
    "kilocode-factory-prod" = {
      id     = "store_h6UeJnixliYrL6zC"
      access = "private"
      region = "fra1"
    }
  }
}

import {
  for_each = local.blob_stores
  to       = vercel_blob_store.all[each.key]
  id       = "${var.vercel_team_id}/${each.value.id}"
}

resource "vercel_blob_store" "all" {
  for_each = local.blob_stores
  name     = each.key
  access   = each.value.access
  region   = each.value.region

  lifecycle {
    prevent_destroy = true
  }
}
