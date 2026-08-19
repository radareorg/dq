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

Items 5, 6 and (below) 8, 10, 15, 16 were FIXED on 2026-08-17 by the
Phase 3 heuristic removal — register roles from drpj, fact-backed names
only, prototype-driven arity, exact symbol/type resolution, one ArchModel
everywhere, RegisterProfile deleted. See NEXT.todo Phase 3. Remaining
follow-up: StackSlot frame-base names are centralized but not yet
profile-derived.

Item 7 (comma-split operands) was FIXED on 2026-08-18: opex.operands is
the default for all opcodes, text splitting is a tagged fallback.

### 9. `pdqo` offsets are fabricated — FIXED 2026-08-19

pdqo now prints the real start address of each top-level statement (from
AST addrRanges via generateFunctionWithLineAddrs); synthetic lines show
padding instead of an invented offset. Original finding:

`src/main.ts:219-227,366-374` computes each output line's address as
`irFn.addr + lineIndex`. The offsets are meaningless. Carry real instruction
address ranges on AST nodes, or drop the feature.

## Modern-r2 Alignment Smells

The strategic direction: stop re-deriving what r2 6.x computes. Commands the
code should use but currently never issues: `aoeq`, `aeim`/`aes`/`aesu`/
`aerj`, `afij`, `afsj`, `afbj`, `afcfj`, `afcrj`, `afcl`, `tcc`, `aft`, `tp`,
`tj`, `axtj`.

### 11. Hand-rolled constant folding instead of the ESIL VM — RESOLVED 2026-08-19 (kept, on purpose)

Investigated and rejected: aae refs and aeim/aesu both lack a
known-constant discrimination (emulation records values for garbage
initial register state — the /bin/ls comparator regressed immediately
when tried). The block-local known-constant gate is what makes the fold
sound; it was rewritten smaller and hardened (reassignment invalidates).
See NEXT.todo 20. Original finding:

`src/analysis/IRBuilder.ts:249-411` (`postProcessIR`) is a full constant
evaluator plus address-to-string folder that duplicates r2 ESIL emulation.
Drive `aeim` + `aesu` per block (or at minimum `aoeq` for canonical ESIL) and
delete this code; it also fixes smells 1-4 as a side effect for folded values.

### 12. ARM64 jump-table recovery scrapes disassembly text

Re-audited 2026-08-18. The structured path is already primary:
`SwitchRecoveryPass.ts:31-38,95-118` consumes r2's `switchop` (agfj) /
`switch_op` (afbj) with min/max/def and full case tables, and the
`detectArm64SignedOffsetJumpTable`/`detectArm64ByteJumpTable` heuristics
(`:155-308`) only fire when r2 left `switch_op` empty. Remaining smells:

- The heuristics text-scrape disasm (`/^br\s+([wx]\d+)/` at `:163,237`,
  `lsl` at `:198`, `ldrsw` at `:244`) and re-decode table bytes via `p8`
  (`:204,:276`) — duplicating r2's `libr/arch/arch_switch.c` analysis.
  First fix is upstream of the pass: make sure r2's jump-table analysis
  actually populated `switch_op` (anal.jmp.tbl* config, analysis level)
  before falling back.
- FIXED 2026-08-18: `baddr`/`daddr`/`dsize`/`amount` are now emitted by
  both JSON emitters (patch in ~/prg/radare2, pending upstream commit)
  and consumed as optional `SwitchInfo.table*` facts in fromR2Switch;
  the arm64 fallback detectors fill the same fields.
- The switch selector expression is re-derived heuristically
  (`FunctionFacts.ts:323+` scrapes the index register from the last jump);
  `switchop.addr` (dispatch address) is available and unused for anchoring.
- `axtj` carries no switch structure (cases are plain CODE xrefs) — it is
  NOT a switch source; drop that idea from earlier notes.
- Only the byte-table heuristic has a unit test; the `ldrsw` signed-offset
  path has none, and there is no x86 jump-table test at all.

Item 13 (invented types) was FIXED on 2026-08-18: afsj/aft signatures,
afvj-authoritative variable types, afcfj prototype fallback, tj/tsj/tej
name resolution; int32 is a display-only default now.

### 14. Calling convention from global aliases, not the function — FIXED 2026-08-19

afcrj is fetched per function and applied to ArchModel before consumers
read argument registers; drpj aliases remain only as the fallback. See
NEXT.todo 18. Original finding:

`src/arch/ArchUtils.ts:107-123` reads `A0..A7` from the global `drpj`
alias_info. Wrong for non-default conventions, float/vector args, and
varargs. Use `afcrj`/`afcfj @ addr` per function and `tcc` for CC
definitions; this also obsoletes most of `CallArgRecovery`'s backward scan.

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

Item 18 (double op fetch) was INVESTIGATED on 2026-08-18: r2 6.2.1 agfj
ops lack opex/mnemonic/cond, so the aoj enrichment is required; the
removal condition is documented in Radare2Client.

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

## 2026-08-18 Full-Source Audit Additions

Full regex + arch-logic sweep of `src/`. Headline numbers: ~99 regexes total,
of which ~58 are benign (ESIL tokenizer, C/Python escaping, r2 name-prefix
stripping, internal keys), 2 scrape r2 text where JSON exists, ~14 parse
disassembly text that `opex`/`aoj` fields replace, and ~25 are arch-specific
register/mnemonic patterns that belong in `src/arch/`.

### 25. ArchModel has no mnemonic/opcode API — FIXED 2026-08-18

src/arch/Instructions.ts now owns OPCODE_MAP, conditionCodeToOperator,
normalizeMnemonic/extractMnemonic and the classification predicates; all
sites listed below were converted (NEXT.todo 24b). Remaining: the arm64
fallback detectors in SwitchRecoveryPass still compare bare mnemonics
(br/adr/ldrb/add) — tracked as 19c. Original finding for reference:

`ArchModel` centralizes registers only. Every instruction-level arch decision
lives in the passes:

- `DisassemblyParser.ts:19-104` `OPCODE_MAP` — the master mnemonic→IROpcode
  table mixing x86/ARM64/MIPS, plus `cmov*`/`mov*` prefix fallbacks
  (`:128-133`). This is the natural seed for the new API.
- `CFGNormalizer.ts:144-158` branch/terminator regexes
  (`^(b|b\.[a-z]+|j[a-z]+)$`), `int3` check at `:151`.
- `ConditionRecovery.ts:201-241` condition-code→operator table (x86 `je/ja/…`
  + ARM `eq/hi/…`); `:255-290` ARM64-only `cbz/cbnz/tbz/tbnz` synthesis.
- `lea` special-cases in `LoopRecoveryPass.ts:378-389`,
  `CallArgRecovery.ts:261,387-393`, `InstructionMapper.ts:415-420,488-489`.
- `InstructionMapper.ts:184-193` x86 xor/sub self-zero idiom;
  `:636` call-mnemonic regex `^(bl|blr|call|jal|jalr|jsr)$`.
- `FunctionFacts.ts:389` `startsWith("ldr")` load check.

Add to ArchModel: `mnemonicToIROpcode`, `isCall/isBranch/isConditionalBranch/
isCompareBranch/isTerminator`, `isLea/isLoad/isStore`,
`conditionCodeToOperator`, `isShiftMnemonic`. Then move `OPCODE_MAP` and the
condition table into `src/arch/` and route all sites above through it.

### 26. Register spots that bypass existing ArchModel APIs — FIXED 2026-08-18

All converted (NEXT.todo 24c); ArchModel gained isZeroRegister,
stackSlotSize, programCounterName, and ArchUtils canonicalFrameBase.
ArgRecoveryPass:84 untouched — the file is dead and slated for deletion
(task 23). Original list:

- `FunctionFacts.ts:290` `["pc","rip","eip"].includes(...)` — use
  `arch.isProgramCounter` (arch is already threaded there).
- `PrologueEpilogueFilter.ts:63` `includes("lr")` — use `arch.isLinkRegister`;
  `includes("wzr")` needs a new `arch.isZeroRegister` (wzr/xzr have no API).
- `CallSiteAnalyzer.ts:319` `pointerSizeForRegister("sp")` — hardcoded stack
  pointer name; add an `arch.stackSlotSize()` accessor.
- `esil.ts:459` `makeReg("pc")` fallback for `$$` — take the PC name from the
  profile.
- `StackSlot.ts:141-146` hardcodes the fp-vs-rbp canonical preference after
  already asking `getFrameAliases`; add `arch.canonicalStackBaseName`.
- `ReachingDefsPass.ts:177,256` and `ArgRecoveryPass.ts:84` (dead file) match
  `^x\d+$|^w\d+$` directly.

### 27. Last two r2 text scrapes in Radare2Client — FIXED 2026-08-18

`isq.` → `isj.` JSON, `s` → `?v $$`, and ExprMapper's `fd` text-cleaning
→ `fdj` with computed `name + delta` (NEXT.todo 24d). Still open from
SMELL 17: LoopRecoveryPass lea/mem display-text regexes and
InstructionMapper:618 fcn-name address recovery.

### 28. Nested control flow is untested — FIXED 2026-08-18 (corpus landed)

Eight new programs cover nested ifs, else-if chains, `&&`/`||`, switch
fallthrough, nested switch, switch-in-loop, if-inside-case, and loop
break/continue. As of 2026-08-19 four pass (switch-fallthrough, nested-if,
if-and-or, loop-break-continue — csel chains, ccmp lifting and
dominance-correct loop recovery fixed them; see NEXT.todo) and four remain
`status: broken` XFAILs with root causes documented in the specs. A nested
forward-skip unit test in ifelse-synthesizer-test PASSES, proving the
AST-level synthesizer nests correctly and the bugs are upstream of it.
Still open from the original note: `switch-sparse-O2.yaml` does not demand
an `if`/`switch` shape (tracked as NEXT.todo 19e).
