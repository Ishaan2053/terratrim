// Prints what HashiCorp's own parser makes of some HCL, in the shape of src/hcl/ast.ts, as one JSON array.
// Sources come from the files named as arguments or, without arguments, from a JSON array of strings on stdin.
// Offsets are bytes; the caller converts them.
package main

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"sort"

	"github.com/hashicorp/hcl/v2"
	"github.com/hashicorp/hcl/v2/hclsyntax"
	"github.com/zclconf/go-cty/cty"
)

type rng struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

type result struct {
	Error string `json:"error,omitempty"`
	Body  *body  `json:"body,omitempty"`
}

type body struct {
	Attributes []attribute `json:"attributes"`
	Blocks     []block     `json:"blocks"`
}

type block struct {
	Type   string   `json:"type"`
	Labels []string `json:"labels"`
	Range  rng      `json:"range"`
	// Between the braces.
	Inner rng   `json:"inner"`
	Body  *body `json:"body"`
}

type attribute struct {
	Name      string `json:"name"`
	NameRange rng    `json:"nameRange"`
	Range     rng    `json:"range"`
	Value     *expr  `json:"value"`
}

type reference struct {
	Path     []string `json:"path"`
	Complete bool     `json:"complete"`
	// Names, indexes and null for a splat, as in src/hcl/ast.ts.
	Steps []any `json:"steps"`
	Range rng   `json:"range"`
}

type call struct {
	Name string  `json:"name"`
	Args []*expr `json:"args"`
}

type entry struct {
	Key   *string `json:"key"`
	Value *expr   `json:"value"`
}

type expr struct {
	Kind       string      `json:"kind"`
	Range      rng         `json:"range"`
	References []reference `json:"references"`
	Value      any         `json:"value,omitempty"`
	Entries    []entry     `json:"entries,omitempty"`
	Items      []*expr     `json:"items,omitempty"`
	Inner      *expr       `json:"inner,omitempty"`
	Call       *call       `json:"call,omitempty"`
}

func main() {
	var sources [][]byte
	if len(os.Args) > 1 {
		for _, path := range os.Args[1:] {
			src, err := os.ReadFile(path)
			check(err)
			sources = append(sources, src)
		}
	} else {
		var texts []string
		check(json.NewDecoder(os.Stdin).Decode(&texts))
		for _, text := range texts {
			sources = append(sources, []byte(text))
		}
	}
	results := make([]result, len(sources))
	for i, src := range sources {
		results[i] = parse(src)
	}
	check(json.NewEncoder(os.Stdout).Encode(results))
}

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// The source being converted. The syntax tree does not say whether a template was quoted or a heredoc.
var src []byte

func parse(source []byte) result {
	src = source
	file, diags := hclsyntax.ParseConfig(src, "", hcl.InitialPos)
	if diags.HasErrors() {
		return result{Error: diags.Error()}
	}
	return result{Body: convertBody(file.Body.(*hclsyntax.Body))}
}

func convertRange(r hcl.Range) rng { return rng{r.Start.Byte, r.End.Byte} }

func convertBody(b *hclsyntax.Body) *body {
	out := &body{Attributes: []attribute{}, Blocks: []block{}}
	for _, a := range b.Attributes {
		out.Attributes = append(out.Attributes, attribute{
			Name:      a.Name,
			NameRange: convertRange(a.NameRange),
			Range:     convertRange(a.SrcRange),
			Value:     convertExpr(a.Expr),
		})
	}
	sort.Slice(out.Attributes, func(i, j int) bool {
		return out.Attributes[i].Range.Start < out.Attributes[j].Range.Start
	})
	for _, b := range b.Blocks {
		out.Blocks = append(out.Blocks, block{
			Type:   b.Type,
			Labels: append([]string{}, b.Labels...),
			Range:  rng{b.TypeRange.Start.Byte, b.CloseBraceRange.End.Byte},
			Inner:  rng{b.OpenBraceRange.End.Byte, b.CloseBraceRange.Start.Byte},
			Body:   convertBody(b.Body),
		})
	}
	return out
}

func convertExpr(e hclsyntax.Expression) *expr {
	out := &expr{Kind: "opaque", Range: convertRange(e.Range()), References: references(e)}
	switch e := e.(type) {
	case *hclsyntax.LiteralValueExpr:
		switch {
		case e.Val.IsNull():
			out.Kind = "null"
		case e.Val.Type() == cty.Bool:
			out.Kind, out.Value = "bool", e.Val.True()
		case e.Val.Type() == cty.Number:
			if f, _ := e.Val.AsBigFloat().Float64(); !math.IsInf(f, 0) {
				out.Kind, out.Value = "number", f
			}
		}
	case *hclsyntax.TemplateExpr:
		if s, ok := plainString(e); ok {
			out.Kind, out.Value = "string", s
		}
	case *hclsyntax.ObjectConsExpr:
		out.Kind = "object"
		for _, item := range e.Items {
			out.Entries = append(out.Entries, entry{objectKey(item.KeyExpr), convertExpr(item.ValueExpr)})
		}
	case *hclsyntax.TupleConsExpr:
		out.Kind = "tuple"
		for _, item := range e.Exprs {
			out.Items = append(out.Items, convertExpr(item))
		}
	case *hclsyntax.FunctionCallExpr:
		out.Call = &call{Name: e.Name, Args: []*expr{}}
		for _, arg := range e.Args {
			out.Call.Args = append(out.Call.Args, convertExpr(arg))
		}
	case *hclsyntax.ParenthesesExpr:
		out.Kind, out.Inner = "wrapped", convertExpr(e.Expression)
	case *hclsyntax.TemplateWrapExpr:
		out.Kind, out.Inner = "wrapped", convertExpr(e.Wrapped)
	default:
		if root, _ := chainRoot(e); root != nil {
			out.Kind = "reference"
		}
	}
	return out
}

func objectKey(e hclsyntax.Expression) *string {
	key := e.(*hclsyntax.ObjectConsKeyExpr)
	if !key.ForceNonLiteral {
		if name := hcl.ExprAsKeyword(key.Wrapped); name != "" {
			return &name
		}
		if s, ok := plainString(key.Wrapped); ok {
			return &s
		}
	}
	return nil
}

func plainString(e hclsyntax.Expression) (string, bool) {
	t, ok := e.(*hclsyntax.TemplateExpr)
	if !ok || !t.IsStringLiteral() || src[t.SrcRange.Start.Byte] != '"' {
		return "", false
	}
	v, _ := t.Value(nil)
	return v.AsString(), true
}

// chainRoot follows `a.b[c][*].d` down to `a.b`. The bool is false if any step on the way was not a static name.
func chainRoot(e hclsyntax.Expression) (*hclsyntax.ScopeTraversalExpr, bool) {
	complete := true
	for {
		switch t := e.(type) {
		case *hclsyntax.ScopeTraversalExpr:
			return t, complete
		case *hclsyntax.RelativeTraversalExpr:
			e = t.Source
		case *hclsyntax.IndexExpr:
			e = t.Collection
		case *hclsyntax.SplatExpr:
			e = t.Source
		default:
			return nil, false
		}
		complete = false
	}
}

func references(e hclsyntax.Expression) []reference {
	out := []reference{}
	// The outermost link of a chain carries its full range, so remember which roots were already reported.
	seen := map[*hclsyntax.ScopeTraversalExpr]bool{}
	hclsyntax.VisitAll(e, func(n hclsyntax.Node) hcl.Diagnostics {
		link, ok := n.(hclsyntax.Expression)
		if !ok {
			return nil
		}
		root, complete := chainRoot(link)
		if root == nil || seen[root] {
			return nil
		}
		seen[root] = true
		ref := reference{Complete: complete, Steps: stepsOf(link), Range: convertRange(link.Range())}
		for i, step := range root.Traversal {
			if r, ok := step.(hcl.TraverseRoot); ok && i == 0 {
				ref.Path = append(ref.Path, r.Name)
			} else if a, ok := step.(hcl.TraverseAttr); ok {
				ref.Path = append(ref.Path, a.Name)
			} else {
				ref.Complete = false
				break
			}
		}
		out = append(out, ref)
		return nil
	})
	sort.SliceStable(out, func(i, j int) bool { return out[i].Range.Start < out[j].Range.Start })
	return out
}

// stepsOf lists the whole chain that ends in e, from its root on.
func stepsOf(e hclsyntax.Expression) []any {
	switch e := e.(type) {
	case *hclsyntax.ScopeTraversalExpr:
		return traversalSteps(e.Traversal)
	case *hclsyntax.RelativeTraversalExpr:
		return append(stepsOf(e.Source), traversalSteps(e.Traversal)...)
	case *hclsyntax.IndexExpr:
		return append(stepsOf(e.Collection), convertExpr(e.Key))
	case *hclsyntax.SplatExpr:
		return append(append(stepsOf(e.Source), nil), stepsOf(e.Each)...)
	default:
		// The item of a splat, where its own steps start.
		return []any{}
	}
}

func traversalSteps(traversal hcl.Traversal) []any {
	out := []any{}
	for _, step := range traversal {
		switch step := step.(type) {
		case hcl.TraverseRoot:
			out = append(out, step.Name)
		case hcl.TraverseAttr:
			out = append(out, step.Name)
		case hcl.TraverseIndex:
			out = append(out, convertExpr(literalIndex(step.SrcRange)))
		}
	}
	return out
}

// literalIndex reads `[0]`, `["a"]` or `.0` again, because a traversal only has the value.
func literalIndex(r hcl.Range) hclsyntax.Expression {
	start, end := r.Start, r.End.Byte
	if src[start.Byte] == '[' {
		end--
	}
	start.Byte++
	start.Column++
	index, diags := hclsyntax.ParseExpression(src[start.Byte:end], "", start)
	if diags.HasErrors() {
		check(diags)
	}
	return index
}
