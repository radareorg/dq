# Contract verification checklist

Each check covers the stated subset. Unsupported code must give INCONCLUSIVE.
See [contracts](contracts.md) for running the CLI, plugins and SMT replay.

- [x] [AArch64 local byte/ESIL checks](contracts.md#local-aarch64-checks) and
      block composition
- [x] [Closed block reports](contracts.md#reading-the-closed-block-report)
      with cycles, direct exits and explicit call and indirect boundaries
- [x] Function coverage, analyzed-function sweep, diagnostics and JSON in both
      plugin hosts
- [x] Entry assumptions, returns, exit predicates and instruction assertions
- [x] Register influence, radius2 SAT models and SMT replay
- [x] JavaScript and full CFabric plugin commands
- [x] Memory and pointer contracts for aligned 64-bit cells
- [x] Stack and callee-saved registers
- [x] Loop invariants and termination under proved finite visit bounds
- [x] Interprocedural contracts for direct AArch64 calls
- [x] Shared integer IR for exact arithmetic
- [x] Architecture-independent contract queries with AArch64 and RV64 backends
- [x] Automatic return contract inference for arithmetic leaves
- [x] [Acyclic conditional returns and local assignments](contracts.md#verify-locals-and-branches)
- [x] [Scoped checks of early returns and continuation](contracts.md#check-early-returns-in-binls)
- [x] [Ordered reads and all comparator exits](contracts.md#check-every-exit-of-an-ls-comparator)
- [x] [Conditional transfers to multiple external destinations](contracts.md#verify-conditional-dispatch)
- [x] [Constant wrapper results across a returning call](contracts.md#verify-a-wrapper-across-a-returning-call)
- [x] [One frame-local byte passed by address](contracts.md#a-pointer-to-a-local-byte)
- [x] [Per-function coverage report for both plugin commands](contracts.md#measure-verification-coverage)
- [x] [Constant register arguments and direct call destinations](contracts.md#check-constant-arguments-at-a-call)
- [x] [AArch64 prologue argument saves](contracts.md#check-saved-arguments-in-main) with an explicit instruction boundary
- [x] Decompiler equivalence for single modular integer return expressions
- [x] [AArch64 direct tail calls](contracts.md#verify-comparator-wrappers-in-binls) with inferred and checked target, argument order, SP and LR

## Try the combined checks

After [selecting radius2](contracts.md#build-and-select-radius2), run
these from the repository root.

```sh
src/verify/main.ts hex://fd7bbfa9fd03009103000094fd7bc1a8c0035fd600040091c0035fd6 0 examples/contracts/frame.json
src/verify/main.ts hex://6000003400040051e0ffff35c0035fd6 0 examples/contracts/countdown.json
src/verify/main.ts hex://1305150067800000 0 examples/contracts/rv64.json
```

The [frame example](../examples/contracts/frame.json) saves X29 and X30,
calls an increment helper at 0x14, then restores the frame and returns.
It checks both saved words, the helper, the caller's result and preserved
registers. In r2 use `af;af @ 0x14;pdqv examples/contracts/frame.json`.
The [countdown](../examples/contracts/countdown.json) checks every visit
to the decrement. The [RV64 example](../examples/contracts/rv64.json)
also checks that X11 cannot affect the return value.

## Memory

In a 64-bit contract, declare `"memory":["x0","x1 + 8"]`. Each expression
is a byte address evaluated at entry. Declaring a cell assumes eight-byte
alignment and ordinary readable and writable data, separate from code.
Use `m0`, `m1`, etc. for contents and `in.m0` for the original value.
Equal addresses share initial contents and writes. The checker first
rules out any reachable access outside the declared cells. A satisfiable
coverage violation is inconclusive for all subsequent properties.
Supported operations include A64 unsigned-offset LDR and STR of X registers.
Independent-register checks with memory are unsupported.

For `str x1, [x0]` followed by RET, use
`{"bits":64,"memory":["x0"],"expects":["m0 == in.x1"]}`.

## Stack and preserved registers

Use `"abi":"aapcs64"` to assume 16-byte entry alignment and check
full-width X19 through X29, the return address X30 and SP on every return.
This covers integer register preservation only. It excludes SIMD, unwind
metadata and platform-specific X18 rules. Use `sp` and `in.sp` in 64-bit
expressions. For a 16-byte frame with a saved register at its bottom,
declare `"memory":["sp - 16"]`. SP-based accesses require 16-byte SP
alignment. Immediate ADD/SUB support SP. For 64-bit STP/LDP with offset, pre-indexed or post-indexed addressing,
declare both cells. For example, `stp x29, x30, [sp, -16]!` requires
`"memory":["sp - 16","sp - 8"]`. Unpredictable register overlap gives
INCONCLUSIVE.

## Loops

For a countdown with a zero guard, a decrement at 4 and a back edge
while nonzero, check the following contract against
`hex://6000003400040051e0ffff35c0035fd6` at address 0.

```json
{"bits":32,"requires":["w0 <= 4"],"loops":[
  {"address":4,"maxVisits":4,"invariant":["w0 > 0","w0 <= in.w0"]}
],"returns":"0"}
```

The invariant holds before every reachable visit, including the first.
The checker asks whether any permitted input can exceed the visit bound.
Only an unsatisfiable answer allows the proof to proceed. Increasing the
precondition to five gives INCONCLUSIVE. Bounds are 1–64 per header per
execution. Existing path and instruction limits apply. This is exhaustive
bounded verification, with no induction over arbitrary iteration counts.

## Calls

For `hex://e9031eaa03000094fe0309aac0035fd600040011c0035fd6`, check

```json
{"bits":32,"requires":["w0 < 10"],"returns":"w0 + 1",
 "calls":[{"address":16,"requires":["w0 < 10"],"returns":"w0 + 1"}]}
```

Declare each direct BL target by its absolute address. Analyze each callee
with `af @ address` before using the plugin. The CLI reads each body itself.
The checker executes actual callee instructions with the caller's state.
Callee requirements are obligations on the caller. Callee `in.` values and
return expressions use the state immediately after BL. Every reached return
must go back to the recorded continuation. The outer link is checked too.
These are contextual proofs for the specified caller. The limits are 16
declared targets, eight nested calls and no recursion or indirect calls.
Register independence with calls is unsupported.

## Shared arithmetic

The target interface in `src/verify/Targets.ts` selects the register file,
ABI result, arithmetic lifter and executor for both verification and inference.
The verifier lifts exact arithmetic to the decompiler's RegisterExpression,
ConstantExpression and BinaryOpExpression nodes with fixed integer widths.
The SMT lowering rejects unknown operators, floating operations and width
mismatches. Control flow and memory retain their instruction models.

## RV64

Select `"arch":"rv64"` explicitly. The default is `"aarch64"`.
For `hex://1305150067800000`, use
`{"arch":"rv64","bits":64,"returns":"x10 + 1"}`. RV64 uses X10 for
returns, X0 for zero and X2 for SP. Supported instructions are uncompressed
ADD, SUB, AND, OR, XOR, ADDI, ANDI, ORI, XORI and RET. Only straight-line
register checks, instruction assertions and independence are supported.
The checker observes values immediately before RET.

## Infer a return contract

Run `src/verify/main.ts --infer hex://00040011c0035fd6 0` or `pdqvi` on
an analyzed integer leaf. For raw RV64 append `rv64` to the CLI invocation.
The inference pass composes explicit register assignments using the shared IR,
then verifies the resulting expression before printing reusable JSON.
It supports one arithmetic width per function. A conditional path may
return the incoming result register unchanged. It makes no claims about intended preconditions
or side effects. An inferred formula describes the modeled implementation.

## Decompiler return equivalence

Use `pdqvd` in the JavaScript or full CFabric plugin. It obtains the C
decompiler's AST from the current AArch64 function and binds parameters by
their recorded entry register storage. It translates supported assignments,
branches and 32-bit or 64-bit returns into a contract and checks the original
instruction bytes. The verdict prints the width and expression checked.

```sh
r2 -NN -q -a arm -b 64 -i r2dq.r2.js -c 'af;pdqvd' hex://00040011c0035fd6
```

Expect `PROVED decompiled 32-bit AST returns (w0 + 1)`. The plugin tests
also change the ESIL hint to add two while retaining the original bytes
and require a counterexample.

This compares return bits using modular integer semantics. Addition,
subtraction, multiplication, AND, OR and XOR commute with projection to the
observed low bits. Wider intermediate values are allowed for these operations.
Narrower intermediate arithmetic, ambiguous argument storage and
unsupported operators can give INCONCLUSIVE. The result does
not certify C compiler behavior, signed-overflow semantics, side effects,
the inferred function prototype or equivalence of arbitrary programs.
