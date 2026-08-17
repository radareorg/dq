# Reflow Code Smell Review

Scope: all TypeScript source under `src/` and the test infrastructure under
`test/`. Updated 2026-08-17 after a full re-review against radare2 6.2.x.
Everything previously listed here that is now fixed has been removed; see git
history for the old entries (argc>3 fallbacks, CFG/switch repair in
Radare2Client, AstFixup call rewrites, printf codegen rewrite, stale
ESILParser, sp:16 heuristic, absolute-offset stack aliasing).

## Executive Summary

Three problem clusters remain:

1. **Correctness bugs in the ESIL lifter and arch model** that corrupt output
   today (wrong `~` semantics, flag ops popping the stack, `r15` treated as
   PC, invented `argc`/`argv` names, comma-split operands).
2. **The integration layer reimplements what modern radare2 already provides.**
   The code never calls `aoeq`, the ESIL VM (`aeim`/`aes`/`aesu`/`aerj`),
   `afij`/`afsj`, `afcfj`/`afcrj`/`afcl`/`tcc`, `aft`, `tp`/`tj`, `axtj`, or
   `afbj`. Jump tables, constant folding, calling conventions, and types are
   all re-derived by hand — often from disassembly text.
3. **The test harness hides failure.** A hardcoded allow-list silently skips
   defined tests, assertions are grep-based with no golden files, and adding a
   test program takes six coupled edits.

The architectural thesis from the previous review still holds in weakened
form: facts now exist (`ConditionRecovery`, `CallSiteFact`, `StackSlotFact`,
`FunctionFacts`, `ArchModel`), but `Structurer.structure()` still maps
instructions to AST first and post-processes, and `ArchModel` is only injected
into `CallArgRecovery` — every other consumer still uses static name lists.

## Correctness Bugs (highest priority)

Items 1-4 (ESIL lifter: `~` as SIGNEXT, flag-op stack corruption, missing
ops/silent token drops, hardcoded 64-bit widths) were FIXED on 2026-08-17,
together with a worse bug found during the fix: the lifter popped binary-op
operands in the wrong order, so every non-commutative op (`- / % << >> < >`)
computed `a OP b` where r2 ESIL means `b OP a`. See NEXT.todo Phase 2 and git
history for details.

### 5. `r15` hardcoded as program counter

`src/arch/ArchUtils.ts:275-279` (`isProgramCounterReg`) and
`src/structurer/InstructionMapper.ts:558-560` treat `r15` as PC. On x86-64
`r15` is a general-purpose register; any use becomes a bogus
goto/tail-call. The PC role is in the `drpj` alias info `ArchModel` already
parses.

### 6. `switch(argc)` and invented `argc`/`argv` names

- `src/structurer/SwitchSynthesizer.ts:324-345` renames any switch expression
  register `w0/x0/r0/eax` to `argc`. A switch on `getchar()`'s return renders
  as `switch (argc)`.
- `src/structurer/ExprMapper.ts:217-221` and
  `src/structurer/InstructionMapper.ts:346-354` fabricate `argc`/`argv` from
  argument index 0/1 for *any* function when no real name is known.

Fix: only surface names that come from `afvj`/`afij` facts; otherwise emit
the register or slot name. Wrong-but-plausible names are worse than raw
registers.

### 7. Comma-split operand parsing for most opcodes

`src/analysis/DisassemblyParser.ts:234-238,298-311`: structured `opex`
operands are only consumed for `Cmp`/`Cmov`/store; every other opcode goes
through `parseOperands()` which does `text.split(",")`. Memory operands like
`[rbp + rcx*4]` or `[x0, x1, lsl 3]` are shredded into garbage.

Fix: prefer `opex.operands` for all opcodes; comma-split only when `opex` is
absent, and mark the result low-confidence.

### 8. Hardcoded call arity table

`src/structurer/InstructionMapper.ts:665-674` `applyKnownCallArity` hardcodes
`{ getenv: 1 }` and truncates arguments. Arity must come from
`tfj`/`afcfj` prototypes only.

### 9. `pdqo` offsets are fabricated

`src/main.ts:219-227,366-374` computes each output line's address as
`irFn.addr + lineIndex`. The offsets are meaningless. Carry real instruction
address ranges on AST nodes, or drop the feature.

### 10. Symbol resolution biased toward `printf`

`src/r2/Radare2Client.ts:262,292` prefers any symbol/flag whose name contains
the literal `"printf"`; `getFunctionType` (`:378-402`) falls back to substring
containment over all type names, which can bind the wrong prototype. Rank by
exact match / `sym.imp.` / xref evidence instead.

## Modern-r2 Alignment Smells

The strategic direction: stop re-deriving what r2 6.x computes. Commands the
code should use but currently never issues: `aoeq`, `aeim`/`aes`/`aesu`/
`aerj`, `afij`, `afsj`, `afbj`, `afcfj`, `afcrj`, `afcl`, `tcc`, `aft`, `tp`,
`tj`, `axtj`.

### 11. Hand-rolled constant folding instead of the ESIL VM

`src/analysis/IRBuilder.ts:249-411` (`postProcessIR`) is a full constant
evaluator plus address-to-string folder that duplicates r2 ESIL emulation.
Drive `aeim` + `aesu` per block (or at minimum `aoeq` for canonical ESIL) and
delete this code; it also fixes smells 1-4 as a side effect for folded values.

### 12. ARM64 jump-table recovery scrapes disassembly text

`src/passes/SwitchRecoveryPass.ts:155-270` matches `/^br\s+([wx]\d+)/`,
`.includes("lsl")`, `.startsWith("ldrsw ")` on disasm text and re-reads table
bytes via `p8`. Modern r2 exposes switch cases structurally in `agfj`/`afbj`
blocks, table refs via `axtj`, and shift/regs via `opex.operands`. Use those;
keep the byte-level scraper only as a provenance-marked fallback.

### 13. Types invented instead of asked

- `src/analysis/IRBuilder.ts:110` hardcodes every function's return type as
  `int32`; the signature (`afij`/`afsj`, populated by `aft`) is never queried.
- `src/analysis/TypePropagator.ts:127,196,208,218,241,248` defaults every
  unknown var/binop/call result to `int32`, overwriting weaker-but-real
  information.
- `src/types/CTypeParser.ts:76` turns unknown type names into a guessed
  32-bit scalar instead of resolving via the r2 type DB (`tj`, `tsj`, `tej`).

### 14. Calling convention from global aliases, not the function

`src/arch/ArchUtils.ts:107-123` reads `A0..A7` from the global `drpj`
alias_info. Wrong for non-default conventions, float/vector args, and
varargs. Use `afcrj`/`afcfj @ addr` per function and `tcc` for CC
definitions; this also obsoletes most of `CallArgRecovery`'s backward scan.

### 15. ArchModel exists but is barely used

Only `CallArgRecovery` consumes `ArchModel`. Static register name lists and
regexes still drive: `InstructionMapper` (`isProgramCounter`),
`PrologueEpilogueFilter.ts:60,190,706`, `MemoryLiftingPass.ts:79`
(`rsp`/`rbp` only), `StackSlot.ts:32,142`, `FunctionFacts.ts:399,422-426`,
`ArchUtils.registerSizeFromName:33-50` and `altWidthReg:52-77` (a static x86
alias map used even inside `ArchModel.fromRegisterProfile:150`).

Fix: inject `ArchModel` into all consumers; build aliases/sizes purely from
`drpj` `parent`/`size`/roles; delete the static tables.

### 16. Two register-profile parsers, one dead

`src/r2/RegisterProfile.ts` and `ArchModel` both parse `drpj`.
`RegisterProfile` is loaded in `IRBuilder.init` (`IRBuilder.ts:44-51`) only to
log a count. Delete it; also add a null guard — `getRegisterProfile()` can
return `null` and `RegisterProfile.fromJson(null)` throws opaquely.

### 17. Remaining text scraping of r2 output

- `src/r2/Radare2Client.ts:497-511` regex-scrapes the `s` command for the
  current offset; use `?v $$`.
- `src/r2/Radare2Client.ts:307-318` regex-parses `isq.` output; use
  `fdj`/`afij`.
- `src/structurer/ExprMapper.ts:372-383` runs text `fd @ addr` and
  string-cleans it while a `fdj` accessor exists in the same client.
- `src/passes/LoopRecoveryPass.ts:353-388` regex-rebuilds `lea`/memory
  operands from display text although `DisassemblyParser` already produced an
  `IRMemoryRef`.
- `src/structurer/InstructionMapper.ts:553` recovers addresses from flag
  names via `/^(?:fcn|sub)\.0*([0-9a-f]+)$/`.

### 18. Redundant double-fetch of ops

`src/r2/Radare2Client.ts:83,115-146`: `getFunctionCFG` runs `agfj`, then a
second `aoj count+32` to "enrich" ops with fields `agfj` already carries in
current r2. One fetch should suffice.

### 19. Silent failure everywhere

- ~24 empty `catch {}` blocks across `src/` (e.g. `Radare2Client.ts:359,452`,
  `IRBuilder.ts:180,327,346,434`, `main.ts:53,72,80,88`).
- `cmdJson` (`Radare2Client.ts:486-494`) returns `null` for both "empty" and
  "command failed" — callers can't distinguish.
- ESIL parse failures leave instructions with no `expr` and no user-visible
  signal (`IRBuilder.ts:181-185`).
- `aaa 2> /dev/null` runs on every `pdq` invocation (`Radare2Client.ts:57`),
  re-analyzing and discarding diagnostics. Skip when analysis already ran.
- `(this as any)` property bags on `Structurer` (`Structurer.ts:94,264-272`).

## Test Infrastructure Smells

Items 20-23 (silent allow-list, grep-only assertions, dead shell harness,
six-edit test addition) were FIXED on 2026-08-17 by the new YAML contract
harness in test/harness/ — see test/README.md and NEXT.todo Phase 1.

### 24. Coverage gaps

(The r2 version guard and CI pin are done.) No test programs exercise: structs, unions, enums, arrays, floats,
varargs, recursion, nested loops, do-while, function pointers, 64-bit and
signedness edge cases, globals (beyond one `static volatile`). Passes with
zero unit tests: `ConstPropPass`, `DeadCodeElimPass`, `MemoryLiftingPass`,
`ReachingDefsPass`, `ControlFlowSynthesizer`, `LocalVarMapper`,
`SlotAnalyzer`, `SwitchSynthesizer`, `LoopSynthesizer`, `CallArgRecovery`,
`CCodeGenerator`, all of `src/export/`. The Python backend is entirely
untested.

## Dead Code and Duplication

- `src/passes/ArgRecoveryPass.ts` — zero importers. Delete.
- `src/structurer/ControlFlowSynthesizer.ts:40` `hasCJmp`, `:47-89`
  `moveTrailingPrintfIntoLoop`/`isPrintfLoopPattern`, and the empty stub
  `LoopSynthesizer.ts:366` — uncalled printf-loop remnants. Delete.
- `src/r2/Radare2Client.ts:44-49` `openBinary` — logs "OPENING", runs `x`
  (a hexdump). Delete.
- `Attic/` directory, 19 checked-in `src/**/*.d.ts` build outputs, stale
  `pdrj` comments in `DisassemblyParser.ts:3,108,112`.
- `src/main.ts:103-251` vs `:257-398` — the per-address and all-functions
  branches duplicate ~140 lines of pipeline (passes, structurer, codegen,
  output formatting). Extract one `decompileOne()` helper.
- Duplicated mnemonic extraction in `CFGNormalizer.ts:160`,
  `SwitchRecoveryPass.ts:317`, `DisassemblyParser.ts:178` — one helper.
- Near-identical call construction in `InstructionMapper.ts:176-198` vs
  `:614-638`.
- Magic address threshold `0x10000` duplicated in `ExprMapper.ts:97` and
  `PrologueEpilogueFilter.ts:642`; should be section/xref evidence anyway.
- `esil.ts` dead branches: `GOTO` pops and re-pushes unchanged (`:221-236`),
  `BREAK` does nothing, `:=` and `!=`/`&&`/`||`/`%` map tokens r2 never emits.
