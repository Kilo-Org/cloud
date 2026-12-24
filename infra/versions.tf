terraform {
  required_version = ">= 1.9.0, < 2.0.0"

  backend "gcs" {
    bucket = "kilo-cloud-opentofu-state"
    prefix = "cloud/v1"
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
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
    vercel = {
      source  = "vercel/vercel"
      version = "~> 2.0"
    }
  }
}
