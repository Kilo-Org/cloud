# Self-serve Cloudflare resources created from infra/self-serve/resources.auto.tfvars.json.
# Create-only root: no import blocks, and every resource keeps `lifecycle { prevent_destroy = true }`.

locals {
  cloudflare_account_id = "e115e769bcdd4c3d66af59d3332cb394"
}

resource "cloudflare_d1_database" "self_serve" {
  for_each              = var.d1_databases
  account_id            = local.cloudflare_account_id
  name                  = each.key
  jurisdiction          = each.value.jurisdiction
  primary_location_hint = each.value.primary_location_hint

  read_replication = {
    mode = "disabled"
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_r2_bucket" "self_serve" {
  for_each     = var.r2_buckets
  account_id   = local.cloudflare_account_id
  name         = each.key
  jurisdiction = coalesce(each.value.jurisdiction, "default")
  location     = each.value.location

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_workers_kv_namespace" "self_serve" {
  for_each   = toset(var.kv_namespaces)
  account_id = local.cloudflare_account_id
  title      = each.key

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_queue" "self_serve" {
  for_each     = var.queues
  account_id   = local.cloudflare_account_id
  queue_name   = each.key
  jurisdiction = each.value.jurisdiction

  settings = {
    delivery_delay           = 0
    message_retention_period = each.value.message_retention_seconds
  }

  lifecycle {
    prevent_destroy = true
  }
}
