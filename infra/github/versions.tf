terraform {
  required_version = ">= 1.9.0, < 2.0.0"

  backend "gcs" {
    bucket = "kilo-cloud-opentofu-state"
    prefix = "github/v1"
  }

  encryption {
    key_provider "gcp_kms" "state" {
      kms_encryption_key = "projects/kilocode/locations/us-central1/keyRings/opentofu-iac/cryptoKeys/state"
      key_length         = 32
    }

    method "aes_gcm" "state" {
      keys = key_provider.gcp_kms.state
    }

    state {
      method   = method.aes_gcm.state
      enforced = true
    }

    plan {
      method   = method.aes_gcm.state
      enforced = true
    }
  }

  required_providers {
    github = {
      source  = "integrations/github"
      version = "~> 6.0"
    }
  }
}

# Reads GITHUB_TOKEN from environment (minted via STS GitHub App in CI).
provider "github" {
  owner = "Kilo-Org"
}
