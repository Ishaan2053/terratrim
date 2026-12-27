variable "environment" {
  type    = string
  default = "production"
}

variable "service_instance_type" {
  description = "Size of every service instance."
  type        = string
  default     = "m6i.large"
}

variable "orders_db_class" {
  type    = string
  default = "db.r6g.xlarge"
}

variable "orders_db_password" {
  type      = string
  sensitive = true
}
