variable "d1_databases" {
  description = "New D1 databases, keyed by database name. Every field is required; null omits that optional attribute."
  type = map(object({
    jurisdiction          = string
    primary_location_hint = string
  }))
  default  = {}
  nullable = false

  validation {
    condition     = alltrue([for name in keys(var.d1_databases) : can(regex("^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$", name))])
    error_message = "Offending d1_databases keys: ${jsonencode([for name in keys(var.d1_databases) : name if !can(regex("^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$", name))])}. Each key must start with a letter or digit, then contain only letters, digits, hyphens and underscores (63 characters max)."
  }

  validation {
    condition     = alltrue([for config in values(var.d1_databases) : config.jurisdiction == null ? true : contains(["eu", "fedramp", "us"], config.jurisdiction)])
    error_message = "Offending d1_databases keys: ${jsonencode([for name, config in var.d1_databases : name if config.jurisdiction == null ? false : !contains(["eu", "fedramp", "us"], config.jurisdiction)])}. Jurisdiction must be null, eu, fedramp or us."
  }

  validation {
    condition     = alltrue([for config in values(var.d1_databases) : config.primary_location_hint == null ? true : contains(["wnam", "enam", "weur", "eeur", "apac", "oc"], config.primary_location_hint)])
    error_message = "Offending d1_databases keys: ${jsonencode([for name, config in var.d1_databases : name if config.primary_location_hint == null ? false : !contains(["wnam", "enam", "weur", "eeur", "apac", "oc"], config.primary_location_hint)])}. Primary location hint must be null, wnam, enam, weur, eeur, apac or oc."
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
    condition     = alltrue([for name in keys(var.r2_buckets) : can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", name))])
    error_message = "Offending r2_buckets keys: ${jsonencode([for name in keys(var.r2_buckets) : name if !can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", name))])}. Each key must be 3-63 lowercase letters, digits or hyphens, with no hyphen at either end."
  }

  validation {
    condition     = alltrue([for config in values(var.r2_buckets) : config.jurisdiction == null ? true : contains(["default", "eu", "fedramp", "us"], config.jurisdiction)])
    error_message = "Offending r2_buckets keys: ${jsonencode([for name, config in var.r2_buckets : name if config.jurisdiction == null ? false : !contains(["default", "eu", "fedramp", "us"], config.jurisdiction)])}. Jurisdiction must be null, default, eu, fedramp or us."
  }

  validation {
    condition     = alltrue([for config in values(var.r2_buckets) : config.location == null ? true : contains(["apac", "eeur", "enam", "weur", "wnam", "oc"], config.location)])
    error_message = "Offending r2_buckets keys: ${jsonencode([for name, config in var.r2_buckets : name if config.location == null ? false : !contains(["apac", "eeur", "enam", "weur", "wnam", "oc"], config.location)])}. Location must be null, apac, eeur, enam, weur, wnam or oc."
  }
}

variable "kv_namespaces" {
  description = "New KV namespace titles."
  type        = list(string)
  default     = []
  nullable    = false

  validation {
    condition     = alltrue([for name in var.kv_namespaces : name == null ? false : can(regex("^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$", name))])
    error_message = "Offending kv_namespaces entries: ${jsonencode([for name in var.kv_namespaces : name if name == null || !can(regex("^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$", name))])}. Each entry must start with a letter or digit, then contain only letters, digits, hyphens and underscores (63 characters max)."
  }

  validation {
    condition     = length(var.kv_namespaces) == length(distinct(var.kv_namespaces))
    error_message = "Offending kv_namespaces entries: ${jsonencode([for name in distinct(var.kv_namespaces) : name if length([for entry in var.kv_namespaces : entry if entry == name]) > 1])}. Entries must be unique."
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
    condition     = alltrue([for name in keys(var.queues) : can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", name))])
    error_message = "Offending queues keys: ${jsonencode([for name in keys(var.queues) : name if !can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", name))])}. Each key must be 1-63 characters: start and end with a lowercase letter or digit, with hyphens only inside and no underscores."
  }

  validation {
    condition     = alltrue([for config in values(var.queues) : config.jurisdiction == null ? true : contains(["eu", "us", "fedramp"], config.jurisdiction)])
    error_message = "Offending queues keys: ${jsonencode([for name, config in var.queues : name if config.jurisdiction == null ? false : !contains(["eu", "us", "fedramp"], config.jurisdiction)])}. Jurisdiction must be null, eu, us or fedramp."
  }

  validation {
    condition     = alltrue([for config in values(var.queues) : config.message_retention_seconds == null ? false : (config.message_retention_seconds >= 60 && config.message_retention_seconds <= 1209600 && config.message_retention_seconds == floor(config.message_retention_seconds))])
    error_message = "Offending queues keys: ${jsonencode([for name, config in var.queues : name if config.message_retention_seconds == null ? true : (config.message_retention_seconds < 60 || config.message_retention_seconds > 1209600 || config.message_retention_seconds != floor(config.message_retention_seconds))])}. Message retention must be a whole number from 60 to 1209600 seconds."
  }
}
