empty_object = {}
empty_tuple  = []
nothing      = null
yes          = true
precedence   = 1 + 2 * 3 - -4 / 5 % 6 >= 7 && !false || a == b
ladder       = a ? 1 : b ? 2 : c ? 3 : 4
nested       = a ? b ? 1 : 2 : 3
paren        = (
  var.x
  +
  1
)
paren_then_step = (var.x).y[0]
index        = var.sizes[each.key].type
index_string = var.sizes["large"].type
legacy_index = aws_instance.web.0.id
splat        = aws_instance.web[*].tags["Name"]
attr_splat   = aws_instance.web.*.tags.Name[var.i]
wrapped      = "${var.x}"
call         = max(1, 2, [3, 4]...)
call_lines   = coalesce(
  var.a, # first
  "b",
)
provider_function = provider::aws::arn_parse(var.arn).region
list_for     = [for s in var.list : upper(s) if s != ""]
map_for      = { for k, v in var.map : k => v... if v.enabled }
map_for_lines = {
  for k, v in var.map :
  k => v
}
keys = {
  bare         = 1
  "quoted"     = 2
  (var.k)      = 3
  "${var.k}-x" = 4
  true         = 5
  null         = 6
  7            = 8
  a.b          = 9
  c : 10,

  d            = { e = [{ f = var.deep }] }
}
newlines = [
  1

  ,
  [
    2,
  ],
]
big   = 123456789012345678901234567890
tiny  = 1.0E-7
zeros = 007
keywords = [in, if, each]
tight=a-b
spaced=a - b
splat_again = a.*.b[0].*.c
stepped_keys = { a["k"] = 1, b.*.c = 2, (d) = 3 }
