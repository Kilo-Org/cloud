mock_provider "cloudflare" {}

# No variables here: this run plans whatever resources.auto.tfvars.json declares,
# so the typed variable validation also applies to an engineer's file (not only to the runs below).
run "plans_resources_auto_tfvars" {
  command = plan
}

run "plans_one_of_each_type" {
  command = plan

  variables {
    d1_databases = {
      "my-db" = {
        jurisdiction          = null
        primary_location_hint = "weur"
      }
    }
    r2_buckets = {
      "my-bucket" = {
        jurisdiction = "eu"
        location     = null
      }
    }
    kv_namespaces = ["my-cache"]
    queues = {
      "my-jobs" = {
        jurisdiction              = null
        message_retention_seconds = 345600
      }
    }
  }

  assert {
    condition     = cloudflare_d1_database.self_serve["my-db"].name == "my-db"
    error_message = "D1 database name must come from the map key."
  }

  assert {
    condition     = cloudflare_d1_database.self_serve["my-db"].primary_location_hint == "weur"
    error_message = "D1 primary_location_hint must be passed to the provider."
  }

  assert {
    condition     = cloudflare_d1_database.self_serve["my-db"].read_replication.mode == "disabled"
    error_message = "D1 read replication must stay disabled."
  }

  assert {
    condition     = cloudflare_r2_bucket.self_serve["my-bucket"].name == "my-bucket"
    error_message = "R2 bucket name must come from the map key."
  }

  assert {
    condition     = cloudflare_r2_bucket.self_serve["my-bucket"].jurisdiction == "eu"
    error_message = "R2 jurisdiction must be passed to the provider."
  }

  assert {
    condition     = cloudflare_workers_kv_namespace.self_serve["my-cache"].title == "my-cache"
    error_message = "KV namespace title must come from the list entry."
  }

  assert {
    condition     = cloudflare_queue.self_serve["my-jobs"].queue_name == "my-jobs"
    error_message = "Queue name must come from the map key."
  }

  assert {
    condition     = cloudflare_queue.self_serve["my-jobs"].settings.message_retention_period == 345600
    error_message = "Queue message retention must be passed to settings."
  }
}

run "plans_default_r2_jurisdiction_and_null_fields" {
  command = plan

  variables {
    d1_databases  = {}
    r2_buckets    = { "my-bucket" = { jurisdiction = null, location = "weur" } }
    kv_namespaces = []
    queues        = {}
  }

  assert {
    condition     = cloudflare_r2_bucket.self_serve["my-bucket"].jurisdiction == "default"
    error_message = "Null R2 jurisdiction must default to default."
  }

  assert {
    condition     = cloudflare_r2_bucket.self_serve["my-bucket"].location == "weur"
    error_message = "R2 location must be passed to the provider."
  }
}

run "rejects_d1_invalid_jurisdiction" {
  command = plan

  variables {
    d1_databases = { "my-db" = { jurisdiction = "mars", primary_location_hint = null } }
  }

  expect_failures = [var.d1_databases]
}

run "rejects_d1_invalid_location_hint" {
  command = plan

  variables {
    d1_databases = { "my-db" = { jurisdiction = null, primary_location_hint = "moon" } }
  }

  expect_failures = [var.d1_databases]
}

run "rejects_d1_invalid_name" {
  command = plan

  variables {
    d1_databases = { "Bad Name" = { jurisdiction = null, primary_location_hint = null } }
  }

  expect_failures = [var.d1_databases]
}

run "rejects_r2_invalid_jurisdiction" {
  command = plan

  variables {
    r2_buckets = { "my-bucket" = { jurisdiction = "mars", location = null } }
  }

  expect_failures = [var.r2_buckets]
}

run "rejects_r2_invalid_location" {
  command = plan

  variables {
    r2_buckets = { "my-bucket" = { jurisdiction = null, location = "moon" } }
  }

  expect_failures = [var.r2_buckets]
}

run "rejects_r2_invalid_name" {
  command = plan

  variables {
    r2_buckets = { "My-Bucket" = { jurisdiction = null, location = null } }
  }

  expect_failures = [var.r2_buckets]
}

run "rejects_r2_name_with_underscore" {
  command = plan

  variables {
    r2_buckets = { "my_bucket" = { jurisdiction = null, location = null } }
  }

  expect_failures = [var.r2_buckets]
}

run "rejects_kv_invalid_name" {
  command = plan

  variables {
    kv_namespaces = ["Bad Name"]
  }

  expect_failures = [var.kv_namespaces]
}

run "rejects_kv_null_entry" {
  command = plan

  variables {
    kv_namespaces = [null]
  }

  expect_failures = [var.kv_namespaces]
}

run "rejects_kv_duplicate_name" {
  command = plan

  variables {
    kv_namespaces = ["my-cache", "my-cache"]
  }

  expect_failures = [var.kv_namespaces]
}

run "rejects_queue_invalid_jurisdiction" {
  command = plan

  variables {
    queues = { "my-jobs" = { jurisdiction = "mars", message_retention_seconds = 345600 } }
  }

  expect_failures = [var.queues]
}

run "rejects_queue_retention_too_small" {
  command = plan

  variables {
    queues = { "my-jobs" = { jurisdiction = null, message_retention_seconds = 59 } }
  }

  expect_failures = [var.queues]
}

run "rejects_queue_retention_too_large" {
  command = plan

  variables {
    queues = { "my-jobs" = { jurisdiction = null, message_retention_seconds = 1209601 } }
  }

  expect_failures = [var.queues]
}

run "rejects_queue_retention_fractional" {
  command = plan

  variables {
    queues = { "my-jobs" = { jurisdiction = null, message_retention_seconds = 60.5 } }
  }

  expect_failures = [var.queues]
}

run "rejects_queue_retention_null" {
  command = plan

  variables {
    queues = { "my-jobs" = { jurisdiction = null, message_retention_seconds = null } }
  }

  expect_failures = [var.queues]
}

run "rejects_queue_invalid_name" {
  command = plan

  variables {
    queues = { "My-Jobs" = { jurisdiction = null, message_retention_seconds = 345600 } }
  }

  expect_failures = [var.queues]
}

run "rejects_queue_name_with_underscore" {
  command = plan

  variables {
    queues = { "my_jobs" = { jurisdiction = null, message_retention_seconds = 345600 } }
  }

  expect_failures = [var.queues]
}
