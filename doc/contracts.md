# Assembly contracts

Use `src/verify/main.ts` to check little-endian AArch64 functions or RV64
arithmetic leaves. See the [verification checklist](verification-plan.md)
for supported instruction forms, assumptions and runnable examples. Use Deno, radare2 and a radius2 build with `--solve` on PATH.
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
| `pdqvi` | Infer and verify an integer return or a scoped AArch64 contract. |
| `pdqvd` | Check an AArch64 AST against the bytes for returns, tail calls, early returns or prologue saves. |
| `pdqvb` | Check the block containing the seek and show each instruction. |
| `pdqvf` | Show local byte/ESIL coverage for every block in the function. |
| `pdqvj` | Print the same function report with per-instruction results as JSON. |
| `pdqvx` | Explain assumptions and list every unproved instruction. |
| `pdqva` | Sweep all functions from `aflj` and summarize coverage. |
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

## Measure verification coverage

Run `make test-verify-ls` from the repository root with a solver-enabled
`radius2` on PATH. It builds the local plugin, analyzes `/bin/ls` with
`aaa` and runs `pdqvi` and `pdqvd` at each function entry. Open
`build/ls-verification.tsv` for the function names, addresses, scopes and
command output. The target reports imports separately and counts one result
per command per function, including functions with several obligations.
It fails on a refutation, missing output, a changed function inventory or
a solver launch failure. Inconclusive results are reported as coverage gaps.

Read the scope before counting proofs. A `prologue`, `early` or `callSetup`
result covers part of the function. A `wrapper` assumes a normal ABI return.
A `flow` can include branches with destination-only checks. None of these
scopes certifies behavior inside an external callee.

## Check saved arguments in main

On the tested macOS arm64 build, `main` has no single return expression.
To find where the compiler keeps the original arguments, run

```sh
r2 -q -c 'aaa;s main;pd 12;pdqvi;pdqvd' /bin/ls
```

`pdqvi` infers and checks this standalone contract. The address depends
on the build. Save the JSON and use `pdqv file.json` at the same entry to
replay it.

```json
{"arch":"aarch64","bits":64,"prologue":{"before":"0x10000098c","saves":{"x20":"x1","x19":"x0"}}}
```

`pdqvd` checks the parameter copies that survive in the decompiled AST.
The pointer `argv` uses all 64 bits. The C parameter `argc` uses 32.

```text
PROVED decompiled AST prologue only before 0x10000098c: x20 = in.x1
PROVED decompiled AST prologue only before 0x10000098c: w19 = in.w0
```

This fallback checks only the straight-line prefix ending immediately
before the named instruction, up to 64 instructions. Each key names a
destination X19–X28. A source X0–X7 compares all 64 bits and W0–W7
compares the low 32. The model assumes instructions complete normally.
It ignores stack contents and excludes SP, FP and LR from the checked
values. It makes no claim about pointer authentication, later branches,
calls or the function result. Loads and control transfers inside the
prefix give INCONCLUSIVE. Whole-function contracts keep their usual scope.

## Verify locals and branches

This AArch64 function increments W0 only when it is nonzero.

```sh
r2 -NNq -a arm -b 64 -i r2dq.r2.js -c 'af;pdq;pdqvi;pdqvd' hex://4000003400040011c0035fd6
```

`pdqvi` follows the branch and produces `((w0 == 0) ? w0 : (w0 + 1))`.
`pdqvd` follows the assignments in the decompiler's if statement and
proves `((w0 != 0) ? (w0 + 1) : w0)`. Both cover every input, including
32-bit wraparound. To try two distinct returns, use
`hex://1f0000716d00005400040011c0035fd600040051c0035fd6`.

Automatic inference handles bounded acyclic paths with uniform arithmetic
width, CMP, B.cond, CBZ, CBNZ and CSEL. The AST checker substitutes pure
integer locals, copies their values at each branch and follows both arms
through joins. Each path must reach a supported return. Loops, calls,
uninitialized reads and ambiguous comparison widths can prevent this proof.

## Check every exit of an ls comparator

The comparator at `0x10000071c` in the tested macOS arm64 build returns
1 or -1 on the first unequal pair of signed fields. It compares a second
pair on a tie. If both pairs match, a 32-bit global determines the argument
order for a tail call to `strcoll`. Check the decompiled function and
replay [the saved contract](../examples/contracts/ls-comparator.json) with

```sh
r2 -q -c 'aaa;s 0x10000071c;pdq;pdqvi;pdqvd;pdqv examples/contracts/ls-comparator.json' /bin/ls
```

The verdict covers all paths from entry to RET or the outgoing branch.
For this build it checks up to seven reads, four W0 return cases, the
target `0x1000046f8`, both outgoing pointers and preservation of SP and LR.
The last two selects use the same comparison. The decompiler saves it in
`is_equal` before the first select overwrites the register it compared.

The standalone AArch64 `flow` contract uses 64-bit expressions and evaluates
its `steps` in order.

- A `read` names a byte address. The checker verifies that the load occurs
  on exactly the expected paths, at that address and with the specified
  width. The first read supplies `m0`, the next `m1`, and so on. For
  example, `m0 + 48` follows a pointer read earlier. A 32-bit result is
  zero-extended. Up to 16 reads and 32 total steps are supported.
- A true `when` ends that path with the specified low 32 bits of W0.
  Remaining paths proceed to the next step. After the last step they
  must transfer to `tail.target` with the listed register values.

The model assumes loads succeed and gives each read an independent
value, even at repeated addresses. A counterexample may therefore require
changing memory between reads. It covers neither address validity nor the
behavior of the called function. Stores and unmodeled instructions prevent
this proof. A shorter scoped check may still succeed.

## Verify conditional dispatch

On the tested macOS arm64 build, the function at `0x100002528` chooses
one of three external destinations. Run

```sh
r2 -q -c 'aaa;s 0x100002528;pdq;pdqvi;pdqvd' /bin/ls
```

The first two 32-bit loads supply `m0` and `m1`. When either is nonzero
the dispatcher branches immediately. Only the other path reads `m2`.
The next step in a `flow` can therefore be a guarded transfer such as

```json
{"when":"(m0 | m1) != 0","tail":{"target":"0x100003e98","args":["x0"]}}
```

Each matching transfer ends the path. The final `flow.tail` covers the
remaining inputs. The checker verifies the destination under each guard,
the listed outgoing arguments, the ordered reads and preservation of SP
and LR. In this example `pdqvi` checks forwarding X0. The decompiler
represents the transfers as external gotos, so `pdqvd` checks their
destinations with empty argument lists and labels them `destination only`.
Neither check executes the destination functions.

## Verify a wrapper across a returning call

These two wrappers call `putchar` with the original argument. One returns
1 and the other returns 0, even when the callee reports an error.

```sh
r2 -q -c 'aaa;pdqvd @ 0x100003288;pdqvd @ 0x1000038e4' /bin/ls
```

An example contract for the first wrapper is

```json
{"arch":"aarch64","bits":32,"wrapper":{"target":"0x100004658","args":["w0"],"w0":1}}
```

The checker verifies a single direct BL within a balanced frame with a
16-byte FP/LR save. Each `args` entry can name an input register to compare
against the corresponding outgoing argument position. A W name compares
32 bits and an X name compares 64. Inference records all eight register positions.
The AST check uses the arguments and widths recovered by the decompiler.

The return check treats X0 through X18 after BL as arbitrary values
(`post0` through `post18` in counterexamples). It assumes the callee
returns normally, preserves the ABI's saved registers, restores SP and
leaves the caller's saved frame intact. Matching signing and authentication
instructions, including RETAA and RETAB, must pair correctly. Authentication
success and normal stack access are assumptions. Callee side effects and
termination are outside the proof.

### A pointer to a local byte

The wrapper at `0x1000038b0` on this build stores the low byte of X0 in
a local, calls `write(1, &ptr, 1)` and returns zero. Try
`pdqvd @ 0x1000038b0` after `aaa`. Its three-argument contract is

```json
{
  "arch": "aarch64",
  "bits": 32,
  "wrapper": {
    "target": "0x100004848",
    "args": ["1", "&byte(x0)", "1"],
    "w0": 0
  }
}
```

Decimal strings specify constant register values. `&byte(x0)` checks that
the pointer passed in X1 equals the address of the byte stored from X0.
The model accepts one frame-relative STURB into allocated local space
below the FP/LR save, and requires a matching stack restore. This proves
what the wrapper passes to `write` and what it returns if `write` returns
normally. It makes no claim that a byte reaches the output stream.

## Check constant arguments at a call

To check an error-reporting helper on the same build, run

```sh
r2 -q -c 'aaa;s 0x100004198;pdq;pdqvi;pdqvd' /bin/ls
```

The helper calls `err(1, "fts_read")`. The inferred contract is

```json
{
  "arch": "aarch64",
  "bits": 64,
  "callSetup": {
    "at": "0x1000041b0",
    "target": "0x100004438",
    "args": ["0x1", "0x100004aed"]
  }
}
```

This checks a straight-line prefix through the target and argument
registers of a direct BL. Arguments are consecutive from X0 to at most
X7. The AST check also compares printable ASCII literals of up to 256
bytes, including a separate NUL terminator, with the mapped bytes at the
candidate pointers. Replaying a saved numeric contract checks pointer
values only. The proof excludes the call's effects, termination, stack
contents and any subsequent instructions. Addresses depend on the build.

## Check early returns in /bin/ls

On the tested macOS arm64 build, run

```sh
r2 -q -c 'aaa;s 0x10000071c;pdq;pdqvi;pdqvd' /bin/ls
```

To isolate the first comparison from the all-exit check above, save the
following standalone contract and replay it with `pdqv` at the function entry.

```json
{
  "arch": "aarch64",
  "bits": 64,
  "early": {
    "from": "0x10000072c",
    "until": "0x100000748",
    "cases": [
      { "when": "x10 s> x11", "w0": 1 },
      { "when": "x10 s< x11", "w0": -1 }
    ]
  }
}
```

The checker starts with arbitrary register values at `from`. The first
matching case must return the given low 32 bits of W0. If none matches,
execution must reach `until` before executing that instruction. A refutation
reports registers at `from`. This proof covers the comparison and its exits.
It excludes the loads that produced X10 and X11 and any later tie breaking.
Both addresses depend on the binary. Inference recognizes a register CMP
followed by conditional skips over constant returns.

## Verify an integer select

A parenthesized conditional `((w0 s> w1) ? w0 : w1)` selects the signed
maximum. Use `>` for unsigned ordering. By default, the comparison and
both values use the contract width. For example, run
`r2 -NNq -a arm -b 64 -i r2dq.r2.js -c 'af;pdqvd' hex://1f00016b00c0811ac0035fd6`.
AArch64 predicates can use a different width. In a 32-bit contract,
`(bv64(x0 s> x1) ? w0 : w1)` compares the full inputs before selecting
their low words. For the reverse case use `bv32(w0 > w1)`. The scope
sets the width of register reads and literals inside the parentheses.
Missing width or insufficient input storage remains inconclusive.

## Verify comparator wrappers in /bin/ls

Does a reverse comparator swap its inputs and still call the intended
comparator? On the tested macOS arm64 build, run this from the repository
root with the plugin installed. Addresses vary by build. On another build,
use `afl` and `pdf` to find a short wrapper ending in a direct `b` to
another analyzed function and adjust the target in the example contract.

```sh
r2 -q -c 'aaa;s 0x1000008dc;pdq;pdqvi;pdqvd' /bin/ls
```

The wrapper saves X0 in X8, swaps X0 and X1, then branches without a RET.
`pdq` shows `return func_100000878(arg2, arg1);`. The next two commands
infer a reusable contract and check the decompiler's expression respectively.

```text
{"arch":"aarch64","bits":64,"tail":{"target":"0x100000878","args":["x1","x0"]}}
PROVED decompiled 64-bit AST tail 0x100000878 (x0 = in.x1, x1 = in.x0, SP and LR unchanged)
```

Replay [the saved contract](../examples/contracts/ls-swap.json) against two
wrappers in the same session. The first proves it. The second refutes it
because it swaps the arguments but jumps to `0x100000804`. Even two zero
inputs demonstrate the wrong destination.

```sh
r2 -q -c 'aaa;pdqv examples/contracts/ls-swap.json @ 0x1000008dc;pdqv examples/contracts/ls-swap.json @ 0x100000868' /bin/ls
```

For a pair with the same destination, compare the pointers passed to
`strcoll`. Both wrappers add 104 bytes to each pointer. Only the second
reverses the order.

```sh
r2 -q -c 'aaa;pdqvd @ 0x100000700;pdqvd @ 0x10000070c' /bin/ls
```

A 64-bit AArch64 `tail` contract checks the target of a direct B leaving
the modeled instruction map, unchanged SP and LR, and one to eight outgoing
registers starting at X0. Each `args` expression uses entry values. Inference
lists consecutive written argument registers starting at X0. The proof
stops at the branch and makes no claim about the callee's result or other
arguments. Omit `returns`, `calls` and `independent` for this check.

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
postcondition to an intermediate instruction. Use an `at` assertion for that.

## Check registers at an instruction

Use the contract's `at` array to assert register values immediately before
or after a specific instruction. Each entry takes an absolute instruction
address and one or both lists of Boolean expressions. Use a decimal number
or a decimal or hexadecimal string for the address. It must fit a safe
integer and be four-byte aligned. In a raw hex buffer the first byte is at
zero. In a binary use the virtual address shown by r2.

This example skips the increment for zero. Both paths reach the RET.

```text
0x0   cbz w0, 0x8
0x4   add w0, w0, 1
0x8   ret
```

```json
{
  "bits": 32,
  "at": [
    {
      "address": "0x4",
      "before": ["w0 == in.w0", "w0 != 0"],
      "after": ["w0 == in.w0 + 1"]
    }
  ]
}
```

Bare registers refer to the state at the selected point. `in.w0` always
means W0 at function entry. Every permitted execution that visits the
instruction must satisfy each predicate. Here the zero input skips the ADD,
so it does not violate `w0 != 0`. After a branch the checker observes the
registers before either successor executes. RET supports only `before`.

Run the [complete contract](../examples/contracts/at.json), which also
checks the joined state at 0x8, from the shell or the plugin.

```sh
src/verify/main.ts hex://4000003400040011c0035fd6 0 examples/contracts/at.json
r2 -NN -q -a arm -b 64 -i r2dq.r2.js -c 'af;pdqv examples/contracts/at.json' hex://4000003400040011c0035fd6
```

To see a counterexample, replace the predicate at 0x8 with
`w0 == in.w0 + 1`. The zero input reaches RET without executing ADD.
Adding `"requires": ["w0 == 0"]` to the original contract makes the
assertions at 0x4 unreachable. The result is INCONCLUSIVE. A missing
instruction or an `after` assertion on RET also yields INCONCLUSIVE.

When replaying SMT, expect `sat` for `requires` and each distinct
`reachable` address, then `unsat` for every violation query. The complete
example has three satisfiable checks and four unsatisfiable violations.
Each site can have a different witness.

## External observations

Use an [external facts file](facts.md) to record a register sample at a
particular instruction.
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
does not import these observations into a contract.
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

On AArch64 set `bits` to 32 for W0 through W30 or 64 for X0 through X30. Use lowercase
register names throughout. Every entry X register starts unconstrained.
W reads take the low half and W writes clear the upper half.
Supply at least one obligation.

| Field | Meaning |
| --- | --- |
| `arch` | Defaults to `aarch64`. Select `rv64` for [RV64 arithmetic](verification-plan.md#rv64). |
| `memory` | Declare [aligned cells](verification-plan.md#memory) by entry address expression. |
| `abi` | Use `aapcs64` for [stack and register checks](verification-plan.md#stack-and-preserved-registers). |
| `loops` | Supply [header invariants and visit limits](verification-plan.md#loops) to prove. |
| `calls` | Check [direct callees](verification-plan.md#calls) in the caller's context. |
| `requires` | All listed predicates must hold at entry. Contradictions give INCONCLUSIVE. |
| `returns` | The exit value of W0 or X0 (X10 on RV64) must equal this expression evaluated at entry. |
| `expects` | Each predicate must hold at every return. Bare registers refer to exit values and `in.w0` or `in.x0` refers to entry. |
| `at` | Check `before` and `after` predicates on every path reaching a specified instruction. |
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
Each feasible path must reach a modeled return or, for a `tail` contract,
a direct branch out of the function. The checker observes registers at
that exit. Faults, interrupts, mapped-address validity and
runtime code changes are outside the model.

Supported AArch64 forms include unshifted register and immediate ADD, SUB,
CMP, AND, ORR and EOR, unshifted register BIC, MOVZ, MOVN, MOVK, CSEL, B,
CBZ, CBNZ, B.cond, NOP and RET X30. Logical immediates use the rotated,
repeated mask encoded in the instruction. MOVK replaces a single 16-bit
field and preserves the other bits within the destination width.
Conditional selects and B.cond require a prior modeled CMP and support EQ, NE,
HS, LO, HI, LS, GE, LT, GT and LE. Register moves encoded as ORR work.
The [verification checklist](verification-plan.md) describes SP arithmetic,
declared memory, direct calls and checked loop bounds. Missing instructions
and unsupported encodings can give INCONCLUSIVE even on infeasible paths.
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

For extended contracts the queries labeled `requires` and `reachable` must
be satisfiable. Coverage, visit bounds, return link checks and all violation
queries must be unsatisfiable. Each reset starts a fresh solver. Check the process exit code and the status
of every JSON line before relying on replay results.

## Local AArch64 checks

When `pdqvd` cannot extract a return expression, inspect individual instructions
in a little-endian AArch64 binary. With the plugin installed, open `r2 /bin/ls`
and run

```text
aaa
s main
pdqvb
pdqvf
pdqvx
pdqvj
pdqva
```

On the macOS binary tested here, `pdqvb` checked 18 of 19 instructions in the
entry block. The stack saves, comparison and conditional branch passed.
Only the pointer authentication instruction `pacibsp` had no ESIL.
Across main, `pdqvf` reported 753 of 771 effects proved and 140 of 153 blocks
complete. Counts depend on the binary and radare2 analysis. The sweep counts
each function's blocks separately, including shared code. Unavailable functions
are excluded from the instruction totals.

For a reproducible example, open `r2 -a arm -b 64 hex://00040011c0035fd6` and
run

```text
af
pdqvb
ahe 2,w0,+,w0,=,w0,x0,=
pdqvb
```

The first check proves both the increment and the return. The hint changes the
ESIL increment to two. The second check refutes the increment and still proves
the return.

The checker decodes instruction bytes independently of the ESIL supplied by
`agfj`. It matches effect structure and asks radius2 whether any register input
can make the values differ. A satisfiable batch is split until the mismatching
instructions are isolated. Register arithmetic uses modular bit vectors.
Local checks also cover `adr`, immediate `tst`, and `add` or `sub` with
a constant left shift of the second register. For `ldrsw`, the checker
requires a four-byte read followed by sign extension and compares the
effective address for unsigned offsets or an X register index with scale
one or four. These local checks assume successful reads. They do not
establish which addresses the function can access at runtime.

For 64-bit immediate `asr`, the checker matches the source, destination and
ESIL arithmetic shift operator and compares the shift count. Immediate and
unshifted register `ccmp` and `ccmn` check the condition, comparison and
fallback write to PSTATE.NZCV.
The model assumes that PSTATE bits 31 through 28 alias the four flags.

For `cmn` and the addition arm of `ccmn`, the checker compares all four
flags. ESIL subtracts a negated operand. The checker compares its carry
and overflow with those of modular addition, including signed overflow
and unsigned wraparound. It accepts a missing result register because
these instructions only update flags. For `subs`, the stored difference
must use the same operands as the comparison. For `cinc`, both the
incremented and unchanged values are checked.

For immediate and unshifted register `cmp`, the checker recognizes the
exact ESIL template for all four NZCV flags, including inverted borrow and
signed overflow. It assumes the standard ESIL flag primitives. A missing
flag assignment leaves the instruction inconclusive. For `csel` and `cset`,
it matches the condition and checks both result arms. For `tbz` and `tbnz`,
it compares the selected bit and checks both successors.

The checker recognizes 32-bit and 64-bit SP-relative `stp` and `ldp` templates with
fixed offsets, pre-indexed saves and post-indexed restores. It checks both
registers, their spacing, the offset and any SP update. A 32-bit pair load
must also clear the upper halves of both X registers. Single loads
and stores with unsigned scaled or signed unscaled offsets compare
address, width and destination or
stored value, assuming successful accesses to the same memory. Direct calls
check the link and target with PC advanced by four. Continuing after a call
assumes identical returning callee behavior. Conditional branches use incoming
flags or register values and check CFG targets. A checked flag consumer says
nothing about an unchecked producer.

### Reading the closed block report

A complete block has a local proof for every instruction. A **closed**
block also has checked continuations along every direct CFG path until a
return or a direct exit from the analyzed function. To find these blocks,
the checker excludes incomplete blocks, calls, unresolved edges and
indirect transfers, then propagates exclusions to predecessors. A fully
checked cycle can remain closed even if execution never terminates.

`pdqvf` marks these blocks and reports whether the entry is closed.
In `pdqvj`, inspect `entryClosed`, `closedBlocks`, `blocks[].closed` and
`blocks[].successors`. A call can pass its target and link checks with
no recorded continuation. An indirect `br` can pass its target register
check. Both leave the entry open if reachable. Use `pdqvx` or the step's
`boundary` field to see where composition stops.

On the tested macOS build, run `aaa` then `pdqvx @ 0x1000008dc`.
All four instructions pass. The last instruction transfers to
`0x100000878`. The target in the instruction metadata agrees with the
bytes and ESIL, lies outside the analyzed function, and has no block
successor. This counts as a direct exit. The step's `directExit` field
records the target. The proof stops at that transfer and makes no claim
about what happens at the target. Here `main` has 140 complete
blocks and zero closed blocks on this build.

Each proved step holds for arbitrary incoming registers. Starting with equal
states, consecutive proved steps therefore preserve equality along the same
execution, including across checked edges to complete blocks. An unchecked step
interrupts this argument. These checks cover local effects only. They do not
establish reachability, termination, callee behavior, a function postcondition
or equivalence of the decompiled AST. Use `pdqv FILE` for explicit contracts and
`pdqvd` for AST checks.

In `pdqvj`, inspect `blocks[].steps[]` for the address, opcode, status and
optional reason. A mismatch makes the enclosing report `REFUTED`. Otherwise, all
steps proved gives `PROVED`, some gives `PARTIAL` and none gives `INCONCLUSIVE`.
Missing analysis or invalid instruction bytes can stop the command with a
plain-text diagnostic before a report exists.
