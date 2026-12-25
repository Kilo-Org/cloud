variable "d1_databases" {
  description = "New D1 databases, keyed by database name. Every field is required; null omits that optional attribute."
  type = map(object({
    jurisdiction          = string
    primary_location_hint = string
  }))
  default  = {}
  nullable = false

  validation {
    condition = alltrue([
      for name, config in var.d1_databases :
      can(regex("^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$", name)) &&
      (config.jurisdiction == null ? true : contains(["eu", "fedramp", "us"], config.jurisdiction)) &&
      (config.primary_location_hint == null ? true : contains(["wnam", "enam", "weur", "eeur", "apac", "oc"], config.primary_location_hint))
    ])
    error_message = "Offending d1_databases keys: ${join(", ", keys(var.d1_databases))}. Each d1_databases key must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$; jurisdiction must be null, eu, fedramp or us; primary_location_hint must be null, wnam, enam, weur, eeur, apac or oc."
  }
}

variable "r2_buckets" {
  description = "New R2 buckets, keyed by bucket name. Every field is required; null omits that optional attribute."
  type = map(object({
    jurisdiction = string
    location     = string
  }))
  default  = {}
  nullable = false

  validation {
    condition = alltrue([
      for name, config in var.r2_buckets :
      can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", name)) &&
      (config.jurisdiction == null ? true : contains(["default", "eu", "fedramp", "us"], config.jurisdiction)) &&
      (config.location == null ? true : contains(["apac", "eeur", "enam", "weur", "wnam", "oc"], config.location))
    ])
    error_message = "Offending r2_buckets keys: ${join(", ", keys(var.r2_buckets))}. Each r2_buckets key must match ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ (lowercase letters, digits and hyphens, 3-63 characters, no hyphen at either end); jurisdiction must be null, default, eu, fedramp or us; location must be null, apac, eeur, enam, weur, wnam or oc."
  }
}

variable "kv_namespaces" {
  description = "New KV namespace titles."
  type        = list(string)
  default     = []
  nullable    = false

  validation {
    condition = (
      alltrue([for name in var.kv_namespaces : can(regex("^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$", name))]) &&
      length(var.kv_namespaces) == length(distinct(var.kv_namespaces))
    )
    error_message = "Offending kv_namespaces entries: ${join(", ", var.kv_namespaces)}. Each kv_namespaces entry must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$ and be unique."
  }
}

variable "queues" {
  description = "New Queues, keyed by queue name. Every field is required; null omits that optional attribute."
  type = map(object({
    jurisdiction              = string
    message_retention_seconds = number
  }))
  default  = {}
  nullable = false

  validation {
    condition = alltrue([
      for name, config in var.queues :
      can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", name)) &&
      (config.jurisdiction == null ? true : contains(["eu", "us", "fedramp"], config.jurisdiction)) &&
      (config.message_retention_seconds == null ? false : (
        config.message_retention_seconds >= 60 &&
        config.message_retention_seconds <= 1209600 &&
        config.message_retention_seconds == floor(config.message_retention_seconds)
      ))
    ])
    error_message = "Offending queues keys: ${join(", ", keys(var.queues))}. Each queues key must match ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ (1-63 characters, hyphens only inside, no underscores); jurisdiction must be null, eu, us or fedramp; message_retention_seconds must be a whole number from 60 to 1209600."
  }
}
