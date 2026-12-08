output "external_ip" {
  value = google_compute_instance.awic.network_interface[0].access_config[0].nat_ip
}

output "ssh" {
  value = "gcloud compute ssh awic --zone ${var.zone} --tunnel-through-iap"
}

output "web_tunnel" {
  value = "gcloud compute ssh awic --zone ${var.zone} --tunnel-through-iap -- -N -L 3000:localhost:3000"
}

output "deploy" {
  value = "ZONE=${var.zone} scripts/deploy.sh --with-data"
}
