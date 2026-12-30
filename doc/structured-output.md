# Structural AST output

Select `pdqe.lang=json` or `pdqe.lang=sexp`, then run `pdq` as usual:

```text
pdqe.lang=json
pdq main
pdqe.lang=sexp
pdq main
```

These renderers export the recovered high-level AST, including explicit gotos,
dereferences, indirect callees, and opaque-effect calls. They do not export the
lower-level IR or CFG. They use the common decompilation pipeline;
renderer-specific recovery such as Kotlin idiom recovery is not enabled by these
language settings.

`pdqj` retains its r2 codemeta format (`name`, `address`, `code`). It is
independent of these renderers: `pdqe.lang=json; pdq` produces an AST document,
while `pdqe.lang=json; pdqj` produces the codemeta wrapper with that document as
its `code` string.

Structural output is always uncolored and ignores `pdqe.includes`. The commands
`pdqo`, `pdqa` and `pdqc` emit the document without offset prefixes, assembly
columns or language headers. Node address ranges supply offsets. `pdql` emits
consecutive documents, one per function. JSON consumers should use a streaming
JSON decoder for that command, rather than expecting a single array.

## Shared schema, version 1

Both formats encode the same data:

```json
{
  "kind": "reflow-ast",
  "schemaVersion": 1,
  "root": {
    "kind": "return",
    "addrRange": ["0x1000", "0x1004"],
    "expr": {
      "kind": "const",
      "addrRange": ["0x1000", "0x1004"],
      "valueKind": "integer",
      "value": "42"
    }
  },
  "types": []
}
```

- `root` is normally a `function` node. The TypeScript renderer entry points
  also support programs, blocks, statements, and expressions with the same
  envelope.
- Node kinds are named, lowercase, and separated with hyphens: `variable-decl`,
  `expr-stmt`, `var-ref`, `member-access`, `array-access`, `switch-case`, and
  `enum-const`, for example. Internal numeric enum values are not exported.
- Node fields follow the explicit field list in
  [StructuredAST.ts](../src/codegen/StructuredAST.ts), matching the AST's public
  names: `statements`, `expr`, `target`, `value`, `condition`, `thenBlock`,
  `elseBlock`, `args`, etc. Missing optional fields are omitted. Empty arrays
  remain arrays. `loopType` is `while`, `do-while`, `for`, or `for-in`.
- `addrRange` is an inclusive-exclusive pair of hexadecimal address strings.
  Goto `target`, call `targetAddr`, and exception `handlerAddr` use the same
  encoding. The AST currently stores addresses as JavaScript numbers: exporting
  them as strings cannot restore precision already lost upstream.
- A `nullish` node has a `literalKind` of `"null"` or `"undefined"`. Numeric
  zero remains a `const` node. A missing result retains the `unknown-value`
  call kind. A variable read can carry `valueKinds`, the possible values at
  that use. For example, `["null", "undefined", "zero"]` describes three
  alternatives after a branch merge.
- Constants have `valueKind` (`string`, `integer`, or `float`) and a string
  `value`. Integer strings are decimal; floats use JavaScript's numeric
  spelling, including `-0`, `NaN`, and `Infinity` when present. A source string
  `"42"` is distinguishable from an integer `42`. Numeric values in other
  metadata remain JSON numbers when finite and safe; unsafe integers and
  nonfinite values become strings.
- `typeInfo`, `signature`, `typeDesc`, and `toType` reference entries in `types`
  using `{"ref":"t0"}`. On declarations, `typeDesc` is a schema v1 alias for
  `typeInfo`. Scripts reading the AST directly should use `typeInfo`.
  Entries have an `id`, a `kind` (`function` for a
  signature, `type-info` otherwise), and public type fields such as `name`,
  `size` (bits), `signed`, `isPointer`, `isArray`, `underlyingType`, or
  `parameters`. Nested types use references too, so recursive types are
  representable. A type known only by name can appear inline as
  `{"name":"SomeType"}`.
- Type IDs are local to each document, assigned in traversal order by object
  identity. Equivalent but separately allocated types can have different IDs.
  Variable references retain their AST names; the format does not invent binding
  identities that the AST has not recovered.
- Annotations and existing `synthetic`, `confidence`, and `provenance` facts are
  retained when present. Call metadata includes `callKind`, `callee`,
  `receiver`, `targetAddr`, and `returnStorage` when available. Compiler
  bookkeeping and arbitrary added object properties are excluded from AST nodes.

Consumers should check `schemaVersion` and tolerate additional fields.

## S-expression encoding

The JSON example above becomes:

```scheme
(reflow-ast
  (schemaVersion 1)
  (root (return
    (addrRange (list "0x1000" "0x1004"))
    (expr (const
      (addrRange (list "0x1000" "0x1004"))
      (valueKind "integer")
      (value "42")))))
  (types (list)))
```

Read this as Scheme data using `read`. It is not executable Scheme.

Strings use the R6RS/R7RS hex escape syntax. With Guile's default reader, enable
that syntax before reading documents containing control characters:

```scheme
(read-enable 'r6rs-hex-escapes)
(read)
```

- Objects with a string `kind` become `(kind (field value) ...)`.
- Other objects become `(record (field value) ...)`, including type references
  such as `(record (ref "t0"))`.
- Arrays become `(list item ...)`; an empty array is `(list)`.
- Strings are quoted, booleans are `#t` and `#f`, and null is the symbol `null`.
- Control characters in strings use Scheme hex escapes with a semicolon
  terminator, such as `\xa;` for a newline. Quotes and backslashes are escaped.
  Names and operators are strings, preventing them from becoming reader syntax.

`list` and `record` are reserved object tags. Field and kind names come from the
schema. Whitespace and indentation are not significant.
