a = "café 😀"
# 😀
block "€" {
  b = <<E
😀 ${x.y}
  E
  c = "café" // decomposed
  été = var.été
}
last = 1