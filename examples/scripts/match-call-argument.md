# Match a function's second argument

The TypeScript source is [match-call-argument.ts](match-call-argument.ts).

The default query matches a call to X with the integer 7 as its second
argument. Pass a function and value after -- to change the query without
rebuilding. Decimal integers are numeric unless followed by the word string.

~~~text
pdq. examples/scripts/match-call-argument.js -- send "hello world"
pdq. examples/scripts/match-call-argument.js -- X 7 string
~~~

In radare2, select the caller to inspect:

```text
s main
pdq. examples/scripts/match-call-argument.js
```

The script uses `pdq.query.calls` on the final AST and tests `call.args[1]`, the
second recovered explicit argument. It reports call-site addresses, including
calls nested inside other expressions. Names and values are compared exactly and
case-sensitively; the string `"7"` differs from the number `7`.

To run the included `X(argc, 7)` fixture with the default configuration:

```sh
make -C examples/scripts match-call-argument
```

This compiles the script using `r2frida-compile -B iife -S -T full`. The JSON
report contains the caller name, query and matching call sites:

```json
{
  "function": "dbg.main",
  "query": { "function": "X", "secondArgument": 7 },
  "matches": [
    { "address": "0x1000003e0", "target": "X" }
  ]
}
```

Addresses and names depend on the input. An empty `matches` array means no
recovered call matched. Indirect calls, missing arguments and nonliteral
arguments (including casts and variable references) are excluded. In particular,
the variable `Y` is different from the string `"Y"`. To match a variable name,
replace the literal test with
`argument instanceof pdq.ast.VarRefExpr && argument.name === "Y"`.

This is a local pattern query over the recovered AST, without interprocedural
evaluation or path feasibility checks. It does not change the AST or export
metadata to radare2; the next ordinary `pdq` uses its usual renderer.
