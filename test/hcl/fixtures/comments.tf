// one
/* two
   lines */ a = /* here */ 1 /* there */ # end
b /* odd */ "label" /**/ {# comment ends the line
  /* } */
  c = [ # "unbalanced
    1, // {
    /* , */ 2
  ]
  d = { # }
    e = 1 # x
    # y
    f = 2 }
}
g {/**/}
h { i = 1 /* fits */ }
# no newline at the end
# last line has no newline /* */