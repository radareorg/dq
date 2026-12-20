# Assembly contracts

Use `src/verify/main.ts` to check a register contract on a little-endian AArch64
leaf function. Use Deno, radare2 and a radius2 build with `--solve` on PATH.
The checker runs separately from the plugin. It uses the Boolector solver
already linked into radius2. No separate solver installation is required.

## Build and select radius2

Use radius2 commit `94a64a8` or a later build with `--solve`. Run these
commands from the r2dq root with the radius2 checkout beside it.
Building inside that checkout picks up its Cargo configuration.

```sh
(cd ../radius2 && cargo build -p radius2)
export PATH="$PWD/../radius2/target/debug:$PATH"
radius2 --help | grep -- --solve
make test-contracts
```

The PATH change applies to this shell. If you already have a compatible
radius2 on PATH, skip the build and export. Older builds without `--solve`
cannot check contracts. The normal decompiler build and test suite do not
require radius2.

## Run inside radare2

The standard JavaScript plugin and the full CFabric plugin share these
commands. The experimental native-only CFabric leaf renderer has no JS
verification engine. The plugin uses a POSIX shell and the radius2 executable.
Set `R2DQ_RADIUS2` to an absolute executable path before starting r2 if
r2pm puts an older build first on PATH. This override applies to the plugin.
The standalone Deno checker finds radius2 on PATH.

```sh
make
export R2DQ_RADIUS2="$PWD/../radius2/target/debug/radius2"
r2 -NN -a arm -b 64 -i r2dq.r2.js hex://00040011c0035fd6
```

At the r2 prompt, run the following commands from the repository root.

```text
pdqv?
af
pdqv examples/contracts/increment.json
pdqv* examples/contracts/increment.json
pdqvs examples/contracts/wrap.smt2
```

| Command | What it does |
| --- | --- |
| `pdqv FILE` | Read a JSON contract, check the analyzed function at the current seek and print each verdict. |
| `pdqv* FILE` | Print the precondition and violation queries without invoking the solver. |
| `pdqvs FILE` | Solve an SMT-LIB file directly and print one JSON result per query. No analyzed function is required. |

The [wrap query](../examples/contracts/wrap.smt2) asks which byte becomes
zero after adding one. Expect `{"model":{"x":"0xff"},"status":"sat"}`.
Here SAT gives an input satisfying the assertion. During verification SAT
on a violation query instead gives a counterexample. An unknown solver
result makes a contract check inconclusive.

Use the SMT-LIB subset described in radius2's `doc/solve.md`. The plugin
passes the query through r2's captured shell command with a restricted
token alphabet. The limit is 100,000 characters per invocation after
comments and excess whitespace are removed. For larger inputs use the
standalone checker or pipe the export directly to `radius2 --solve`.

Run `make test-contract-plugins` to exercise the JavaScript plugin.
After `make cfabric`, include the full CFabric plugin on macOS with
`make test-contract-plugins CONTRACT_PLUGIN="$PWD/build/cfabric/core_r2dq_cfabric.dylib"`.
Use the corresponding `.so` path on Linux.

## Addresses, @ and at

Use r2's `@` to select an analyzed function by its entry address for a
single command. For example, in the session above, move to the RET and
check the function starting at zero without changing the saved seek.

```text
s 4
pdqv examples/contracts/increment.json @ 0
s
```

The last command shows `0x4`. Selecting a function does not move the
postcondition to an intermediate instruction. Contracts compare entry and
return state. For a register **observation** before or after a particular
instruction, use the `at` field in an [external facts file](facts.md).
For example, this row records one observed X0 just before the RET.

```json
{
  "kind": "register", "function": "0x0", "scope": "before", "at": "0x4",
  "strength": "observation", "source": "trace", "session": "run1",
  "register": "x0", "bits": 64, "value": "0x6"
}
```

Put the row in the facts document's `facts` array and set
`pdqe.analysis.facts=/path/to/facts.json` before `pdq`. The verifier
does not import these observations. An `at` key in a contract is rejected.
To check the increment for an entry value of five, set
`"requires": ["w0 == 5"]` and `"returns": "6"` in a 32-bit contract.

## Check an increment

The bytes below encode `add w0, w0, #1` followed by `ret`.

```sh
src/verify/main.ts hex://00040011c0035fd6 0 examples/contracts/increment.json
```

[The contract](../examples/contracts/increment.json) reads as follows.

```json
{
  "bits": 32,
  "requires": ["w0 < 100"],
  "returns": "w0 + 1",
  "expects": ["w0 > in.w0"],
  "independent": [{ "source": "w1", "sink": "w0" }]
}
```

The checker proves all three obligations. Remove the bound and the addition
still implements the specified return expression, but the result can wrap.

```sh
src/verify/main.ts hex://00040011c0035fd6 0 '{"bits":32,"returns":"w0 + 1","expects":["w0 > in.w0"]}'
```

Expect `PROVED returns w0 + 1` and `REFUTED expects w0 > in.w0`. The low
32 bits of the counterexample's entry X0 are `0xffffffff`. Adding one produces
zero. A counterexample is one satisfying assignment, with zero registers omitted.

For a real binary, use a function entry virtual address in decimal or hex.
This checks the Swift Counter.count initializer in the existing fixture.

```sh
src/verify/main.ts test/bin/swift/swift-basics-darwin-arm64 0x100000cd4 '{"bits":64,"returns":"0"}'
```

For signed maximum, the instructions are `cmp w0, w1`, `csel w0, w0, w1, gt`
and `ret`. The [maximum contract](../examples/contracts/maximum.json) checks
both lower bounds and that the result equals one of the inputs.

```sh
src/verify/main.ts hex://1f00016b00c0811ac0035fd6 0 examples/contracts/maximum.json
```

## Contract language

Set `bits` to 32 for W0 through W30 or 64 for X0 through X30. Use lowercase
register names throughout. Every entry X register starts unconstrained.
W reads take the low half and W writes clear the upper half.
Supply at least one obligation.

| Field | Meaning |
| --- | --- |
| `requires` | All listed predicates must hold at entry. Contradictions give INCONCLUSIVE. |
| `returns` | The exit value of W0 or X0 must equal this expression evaluated at entry. |
| `expects` | Each predicate must hold at every return. Bare registers refer to exit values and `in.w0` or `in.x0` refers to entry. |
| `independent` | Each source names an entry register and each sink names an exit register. |

Use decimal or `0x` constants fitting the contract width. Arithmetic wraps at
that width. Operators from highest to lowest precedence are unary `!`, `~`,
`-`, then multiplication, addition/subtraction, comparisons, equality
(`==`, `!=`), bitwise AND, XOR, OR, logical AND (`&&`) and logical OR
(`||`). Comparisons `< <= > >=` are unsigned. Use `s< s<= s> s>=` for signed
comparisons. Parenthesize masks, e.g. `(w0 & 3) == 0`. Predicates must be
Boolean. Expressions are limited to 4096 characters.

## Register source and sink checks

The checker compares two executions with identical entry state except for
the source. Both executions must meet the preconditions. If the sink can
differ, radius2 supplies the first assignment and the second source value as
`other`. For a W source the two upper halves stay identical.

```sh
src/verify/main.ts hex://4100003400040011c0035fd6 0 '{"bits":32,"independent":[{"source":"w1","sink":"w0"}]}'
```

This is `cbz w1, done` followed by the increment and then `done: ret`.
The check fails because W1 controls whether W0 changes. In contrast,
`eor w0, w1, w1` always returns zero even though it reads W1.
A precondition that fixes the source can make independence hold trivially.
The check observes only the chosen exit value. It says nothing about timing,
intermediate states or other outputs.

## Proof scope and replay

The checker reads `agfj` instruction bytes, validates them with r2dq's address
and integer helpers and derives successor addresses from the encodings.
It assumes radare2 supplied the intended bytes and mapping. It uses a dedicated
instruction model so heuristic decompiler rewrites cannot remove a path.
Each syntactic path must reach a plain RET X30. The observation point is
immediately before RET. Return-address validity, ABI compliance, faults,
interrupts and runtime code changes are outside the model.

Supported forms include unshifted register ADD, SUB, CMP, AND, ORR and EOR,
immediate ADD, SUB and CMP, MOVZ, CSEL, B, CBZ, CBNZ, B.cond, NOP and RET X30.
Conditional selects and B.cond require a prior modeled CMP and support EQ, NE,
HS, LO, HI, LS, GE, LT, GT and LE. Register moves encoded as ORR work.
SP operands, memory, calls, loops, missing instructions and unsupported
encodings give INCONCLUSIVE even on syntactic paths excluded by a precondition.
Limits are 256 instructions per path, 2048 total instruction visits, 128 returns
and a 10-second Boolector solver timeout per query.

The solver first checks that the assumptions are satisfiable. For each
obligation it looks for a legal input violating the claim using fixed-width
bit vectors. An unsatisfiable violation query proves the claim under the
model. This trusts the instruction model, translation and radius2's Boolector
backend.

r2dq translates each supported instruction into a symbolic register update
and combines the path conditions at returns. It sends each query on stdin
to `radius2 --solve`. This mode constructs symbolic bit vectors and solves
the assertions directly, outside the normal radius2 path search. No search
cutoff can be mistaken for an unsatisfiable violation. The CLI returns JSON
with `status` equal to `sat`, `unsat` or `unknown`. A `sat` result includes
a `model` of hexadecimal strings so 64-bit inputs stay exact. Only `unsat`
on a violation query produces PROVED. See `doc/solve.md` in radius2 for
the supported SMT-LIB subset and protocol.

| Exit | Result |
| --- | --- |
| 0 | All obligations PROVED |
| 1 | At least one REFUTED with a counterexample |
| 2 | INCONCLUSIVE, including input errors and solver failures |

To audit the generated SMT-LIB, use export mode. Exit zero here means export
succeeded. Replay should print one `sat` for the preconditions followed by
three `unsat` results for the increment contract. Check for solver errors too.

```sh
src/verify/main.ts --smt2 hex://00040011c0035fd6 0 examples/contracts/increment.json | radius2 --solve
make test-contracts
```

Each reset starts a fresh solver. Check the process exit code and the status
of every JSON line before relying on replay results.
