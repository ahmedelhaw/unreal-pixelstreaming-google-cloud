terraform {
  required_version = ">= 1.10.0"

  # Recommended for team/production use: store state in a versioned GCS bucket
  # instead of local disk (keep local terraform.tfstate* out of git).
  # backend "gcs" {
  #   bucket = "your-terraform-state-bucket"
  #   prefix = "streampixel/state"
  # }

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = "~> 8.12"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.9"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
  zone    = var.zone
}

provider "google-beta" {
  project = var.project_id
  region  = var.region
  zone    = var.zone
}
