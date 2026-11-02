# RALIFT?

--font=block --markdown --label:home --gotokey:x:internals --gotokey:d:demo
--notes:Launch from this repository: r2 -i doc/slides.r2.md -. Use a terminal of
at least 100x32; 120x36 is comfortable. R/r cycles themes, Ctrl-R reloads, 1/2
changes page layout. Requires the updated r2slides renderer. The slide examples
are explanatory unless explicitly marked as captured output. This deck contains
56 slides.

## Runtime-aware decompilation for radare2

```text
machine code         runtime knowledge
      ╲                    ╱
       ╲                  ╱
        ESIL  →  IR  →  AST
                      │
         readable, idiomatic source
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
```

**pancake** · author of radare2 · NowSecure

No final name yet. **Help me name it!**

`n` next · `R` theme · `x` internals · `d` demos

# pancake

--font=block --markdown --notes:Speaker introduction supplied by the author.
Keep this personal; do not imply that experimental decompiler output is an
official NowSecure product.

## I build tools to understand programs

- Author of **radare2** and this decompiler experiment
- Working at **NowSecure**
- Free software, reverse engineering, runtimes

```text
     radare2                         ralift?
inspect the binary           recover the program
       └───────────────────┬───────────────────┘
                      same workspace
```

Today: some history, a look inside, and real examples.

# Lowering Lost

--font=block --markdown --source:Implementation
examples|../src/semantics/SwiftABI.ts|../src/semantics/Kotlin.ts|../src/semantics/DartTypes.ts
--notes:Illustrative transformations, not three captures of one program.
Compilation preserves behavior but lowers language abstractions into runtime
protocols and machine operations.

```text
   SOURCE IDEA           WHAT THE BINARY MAY CONTAIN

   "hello"               two integer words + a tag
   user?.name            null branch + temporary + getter
   value == 15           compare against tagged integer 30
```

Disassembly describes the operations.

**The runtime explains the representation.**

That is where many of the useful clues survive.

# Some history

--font=block --markdown --source:2015 ESIL
talk|https://radare.org/get/lacon2k15-esil.pdf --source:2018 ecosystem
snapshot|https://www.radare.org/get/THC2018.pdf --source:Ghidra integration
already established by GSoC 2020|https://www.radare.org/gsoc/2020/ideas.html
--source:pdc introduced
2015-04-16|https://github.com/radareorg/radare2/commit/43dfbd9820bfefdaa88e49dd5e0b1bdf897e29d9
--source:Project milestones|git log: 6922709, 99e697a, 4683c78, fad3d7f
--notes:This is a set of dated snapshots, not release dates for every project.
The 2018 talk lists Boomerang as abandoned, Snowman/RetDec as supported, Radeco
as work in progress and r2dec as actively maintained. Those are historical
statuses.

```text
2015    pdc introduced (16 April); ESIL + Radeco research
  │
2018    r2dec / Radeco / RetDec / Snowman / Boomerang
  │
2020    Ghidra's decompiler already integrated into r2
  │
2025    this repository starts; C and Python output
  │
2026    runtime recovery and more source languages
```

Different engines have explored different tradeoffs.

# pdc

--font=block --markdown --source:Official radare2 book,
PseudoDecompiler|https://book.rada.re/arch/decompile.html --source:Current
implementation|../../radare2/libr/core/p/pseudo/ --source:Initial pdc
implementation,
2015-04-16|https://github.com/radareorg/radare2/commit/43dfbd9820bfefdaa88e49dd5e0b1bdf897e29d9
--notes:The book describes pdc as the built-in pseudo-decompiler combining ESIL,
pseudo-disassembly and metadata. The local checkout also contains pdc_ast.c;
avoid claiming that pdc can never gain structure. No comparative performance
benchmark is implied.

## The built-in starting point

```text
disassembly + pseudo plugins + ESIL + analysis metadata
                       │
                      pdc
                       │
              higher-level pseudo code
```

- Introduced **16 April 2015**; included with radare2
- Works across **all architectures supported by r2**
- Uses architecture **pseudo plugins** via `asm.pseudo`

Try it before installing anything else: **`pdc`**.

# r2dec

--font=block --markdown --source:r2dec README|https://github.com/wargio/r2dec-js
--source:r2dec architecture
handlers|https://github.com/wargio/r2dec-js/tree/master/js/libdec/arch
--source:Objective-C message
semantics|https://github.com/wargio/r2dec-js/blob/master/js/libdec/core/objc.js
--notes:r2dec is a maintained project in the ecosystem, but do not turn that
into an unverified claim about release cadence. Its architecture-specific
handlers differ from this project's ESIL-centered generic lifter. ObjC
message-send recovery is implemented in core/objc.js and architecture call
handlers. Supported architectures and packaging can change; consult its README.

## Architecture handlers → pseudo-C

- JavaScript decompiler with architecture-specific semantics
- Recovers control flow and simplifies expressions
- Understands **Objective-C semantics**, including message sends
- `pdd` for source; `pdda` alongside assembly

```text
decoded instructions → architecture handlers → pseudo-C
```

**Our starting point:** reuse ESIL instruction semantics, then add runtime facts
and multiple source renderers.

Install r2dec with `r2pm -i r2dec`.

# Radeco

--font=block --markdown --source:Radeco
repository|https://github.com/radareorg/radeco --source:2015 ESIL
talk|https://radare.org/get/lacon2k15-esil.pdf --notes:Radeco has limited
maintenance and remains part of the ESIL decompiler ecosystem. This project is a
different codebase, not a Rust-to-TypeScript port.

## An earlier ESIL decompiler experiment

```text
ESIL → RadecoIL / SSA → analyses → C-like output
           │
           └── symbolic execution research
```

- Rust, ESIL, a dedicated intermediate representation
- A useful part of radare2's decompiler history
- **Poorly maintained**, with limited development activity

This project revisits ESIL lifting in a different implementation.

# r2ghidra

--font=block --markdown --source:r2ghidra
README|https://github.com/radareorg/r2ghidra --source:r2ghidra
releases|https://github.com/radareorg/r2ghidra/releases --notes:The Ghidra
decompiler is a native C++ engine; the plugin does not need the Java GUI. Its
input analysis comes from r2, so results need not match Ghidra's own
application. This deck makes no quality or speed ranking against it.

## Ghidra's native engine, inside radare2

```text
r2 analysis + Sleigh / P-code → Ghidra decompiler → C
```

- `pdg` decompiles the current function
- Native integration; no Java GUI required
- Engine behavior depends on the supplied analysis
- A useful independent output to compare

**We explore:** ESIL plus runtime-specific source recovery.

Install with `r2pm -ci r2ghidra`.

# Other routes

--font=block --markdown --source:RetDec plugin README, pdz
command|https://github.com/radareorg/r2retdec --source:Snowman and JADX
integration listing|https://book.rada.re/arch/decompile.html --source:JADX
upstream|https://github.com/skylot/jadx --source:Decai
README|https://github.com/radareorg/r2ai/tree/master/decai --notes:The RetDec
plugin README uses pdz; the book still lists pde, so show the plugin's own
command here. Legacy plugin compatibility must be checked against the actual
installed r2. Listing a bridge does not claim it was built during this talk's
preparation.

| Route            | Approach                              |
| ---------------- | ------------------------------------- |
| r2retdec / `pdz` | RetDec integration                    |
| r2snow           | Snowman integration for Intel targets |
| r2jadx           | Delegate Android bytecode to JADX     |
| decai / r2ai     | Model-assisted rewriting and analysis |

These remain different approaches to recovery.

This project's decompilation path uses explicit analyses and rules; running
`pdq` does not require a language-model service.

# Current landscape

--font=block --markdown --source:Official radare2
book|https://book.rada.re/arch/decompile.html
--source:r2dec|https://github.com/wargio/r2dec-js
--source:r2ghidra|https://github.com/radareorg/r2ghidra
--source:Decai|https://github.com/radareorg/r2ai/tree/master/decai
--source:r2garlic, Garlic DEX/Dalvik
integration|https://github.com/radareorg/r2garlic --source:Local project
state|../README.md|../src/main.ts --notes:Snapshot reviewed 2026-10-21. The
table classifies approaches and documented availability; it is not a benchmark
or a promise of plugin compatibility. Consult upstream before installation.
r2garlic provides pd:G for a method, pd:Gc for a class and pd:Ga for all
classes. Local implementation references describe the inspected checkout.

| Family                  | Role in the ecosystem                         |
| ----------------------- | --------------------------------------------- |
| pdc                     | Built-in pseudo-decompiler                    |
| r2dec                   | Architecture handlers + Objective-C semantics |
| r2ghidra                | Installable Ghidra engine integration         |
| Radeco                  | ESIL research; poorly maintained              |
| RetDec / Snowman / JADX | Other engines and specialized bridges         |
| r2garlic / `pd:G`       | Garlic DEX/Dalvik decompiler integration      |
| decai / r2ai            | Model-assisted analysis                       |
| ralift / rade / `pdq`   | Experimental ESIL + runtime recovery          |

**Compare explanations of the same function.**

# Project history

--font=block --markdown --source:Local git
history|6922709|a2a2e43|99e697a|fba3a2d|4ac11cb|4683c78|b6df4b2|7013c04|52bdcbc|fad3d7f|c1734aa
--notes:Dates and milestones come from the repository's own git log. These are
implementation milestones, not claims of complete language support. The README
still labels the plugin experimental.

```text
2025-05    first commit; initial working pipeline
2025-08    initial Python renderer
2026-04    loop recovery based on CFG facts
2026-08    YAML contracts; Swift, Dart, Hermes, C++ work
2026-09    Kotlin renderer and regression fixes
```

The direction changed as the corpus grew:

**decode instructions → recover values → recognize runtimes.**

Current status: an experimental plugin, with concrete fixtures.

# The hardest part

--font=block --markdown --label:naming --notes:The naming history and joke come
from the author. pdq meant quick; ralift, rade and Reflow have all been project
names. This is not a dated rename timeline or a final branding decision.

## Choosing a name

The hardest part of building this decompiler?

**Deciding what to call it.**

```text
pdq       "quick"
ralift
rade
Reflow
...
```

The project keeps evolving. So does its name.

**Suggestions welcome!**

# Build + install

--font=block --markdown --source:Build and installation
targets|../Makefile|../README.md --source:Plugin
registration|../src/r2plugin.ts|../src/main.ts --notes:These are literal shell
commands for building and installing the decompiler, not actions performed by
the slide viewer. Start with radare2 and r2pm installed. The README installs
r2frida to obtain r2frida-compile; make invokes it through r2pm. user-install
copies the bundle into the user plugin directory reported by r2pm -H
R2PM_PLUGDIR. Deno is used for development checks, not to execute the installed
plugin. To try a build without installation, use r2 -i reflow.r2.js /bin/ls.

```sh
git clone https://github.com/radareorg/rade
cd rade
r2pm -ci r2frida
make
make user-install
r2 /bin/ls
```

`make` bundles the TypeScript into **reflow.r2.js**. `make user-install` copies
it into the user plugin directory.

Inside the new r2 session: **`aaa`**, then **`pdq`**.

Development tools: **Deno** for tests and formatting.

# Why TypeScript

--font=block --markdown --source:Typed IR and
AST|../src/ir/IR.ts|../src/ast/HighLevelAST.ts --source:Runtime and build
integration|../src/r2plugin.ts|../src/r2pipe.ts|../Makefile|../tsconfig.json
--source:Standalone development checks|../test/harness/unit.ts --notes:These are
the practical benefits of this implementation choice, not a performance
comparison or a quotation about the original author's motivation. TypeScript
targets ES2020 and is bundled to JavaScript; r2's embedded JS runtime executes
the installed plugin. The same source modules can be exercised under Deno
outside r2. TypeScript annotations do not change JavaScript number precision or
arithmetic behavior.

```text
typed IR + AST + passes + renderers
                 │ bundle
                 ▼
           reflow.r2.js
                 │
       radare2's embedded JS runtime
```

- Types make compiler data structures easier to evolve
- Classes, maps, and garbage collection suit graph transformations
- The decompiler ships as a JavaScript plugin

**TypeScript adds checks; JavaScript still defines the arithmetic.**

# 64-bit addr

--font=block --markdown --source:Current address
representation|../src/ir/IR.ts|../src/r2/RadareInterface.ts|../src/r2/Radare2Client.ts
--source:Exact wide
constants|../src/r2/esil.ts|../src/ir/ConstantFolding.ts|../src/analysis/IRBuilder.ts
--source:Packed Swift values|../src/semantics/SwiftABI.ts --notes:Addr is
currently an alias for number, and CFG, AST ranges and client caches use numeric
addresses. Ordinary JSON.parse reads numeric addresses as JavaScript numbers.
Integers through 2^53-1 are safe; many user-space addresses fit, but arbitrary
64-bit addresses do not. ESIL literals are parsed from text into number or
bigint according to range; wide integer folding uses BigInt and explicit widths
rather than Number's 32-bit bitwise operations. Full-width address support would
require a lossless representation across ingestion, CFG, AST and export, not
converting an already-rounded Number to BigInt.

| Information                       | Current representation     |
| --------------------------------- | -------------------------- |
| Function / CFG / AST addresses    | JavaScript `number`        |
| ESIL integer constants            | `number` or exact `bigint` |
| Wide masks, shifts, packed values | `BigInt` arithmetic        |

```text
0x100000c2c          fits the safe integer range
0x123456789abcdef0   stays BigInt as an ESIL constant
```

`number` safely represents integers through **2^53 - 1**.

**Arbitrary 64-bit addresses are not lossless end to end yet.** They need BigInt
or strings throughout the address pipeline.

# Runtime clues

--font=block --markdown --source:Semantic modules|../src/semantics/

```text
      CODE                      METADATA
instructions, ESIL          names, types, strings
          ╲                    ╱
           ╲                  ╱
        .-- RUNTIME SEMANTICS '--.
        │ ABI │ protocols │ tags │
        `------------.-----------'
                     │
               SOURCE IDIOMS
```

- A string's layout can identify a literal.
- A method descriptor can identify arguments.
- A runtime protocol can identify a language construct.

# Inside pdq

--font=block --markdown --label:internals --gotokey:d:demo --gotokey:b:home
--source:Engine and command layer|../src/engine/Decompiler.ts|../src/main.ts
--source:IR, AST and
renderers|../src/ir/IR.ts|../src/ast/HighLevelAST.ts|../src/codegen/Renderers.ts
--notes:Read this as layers of representation, not a list of mandatory passes.
IRBuilder builds a connected per-function IR from r2 facts. Configured IR
rewrites run first, then reaching definitions, optional CIL stack recovery, and
loop analysis. Structurer consumes IR plus snapshots and loop facts to build an
AST. Type propagation and typed-memory rewriting precede later language-specific
preparation. Kotlin idioms run in renderer.prepareFunction before the
beforeRender hook. The engine returns in-memory objects, diagnostics and a
prepared renderer; main.ts generates output and optionally exports metadata. The
selected source language influences lifting and recovery before printing. There
is no mandatory SSA conversion or serialization between stages.

## Layers of representation

```text
r2 facts       decoded operations, CFG, metadata
    │
IR             effects in connected basic blocks
    │          IR rewrites + value / loop facts
AST            statements, expressions, control flow
    │          type propagation + runtime idioms
prepared AST   typed fields, calls, language constructs
    │
renderer       source / JSON / s-expressions
```

Each layer adds meaning while retaining links to machine addresses.

The passes share **in-memory objects**. Runtime facts enter at several stages,
according to the selected source language.

# r2 data sources

--font=block --markdown --source:Client queries and
caches|../src/r2/Radare2Client.ts --source:Lifting and function
facts|../src/analysis/IRBuilder.ts|../src/analysis/FunctionFacts.ts
--notes:Radare2Client wraps the host command API, normalizes replies, and caches
shared metadata. IRBuilder enumerates functions with aflj and selects functions
by entry or a containing address. analyzeAll runs aaa only when aflc reports no
existing functions, preserving an already analyzed session. agfj supplies
blocks, operations and edges; aoj enriches operations with structured operands.
drpj supplies register widths, aliases and roles, while afcrj supplies
per-function calling-convention registers. Type queries include tj/tfj/tsj/tej
and exact entries in the type store. iwj supplies loader exception metadata; icj
and dedicated integrations supply runtime facts when available. The client also
reads relocations, exact-address names, raw bytes and strings on demand.
Availability and quality depend on the r2 loader, decoder, analysis and
installed plugins.

## The client combines several kinds of evidence

| Fact                              | Typical r2 source            |
| --------------------------------- | ---------------------------- |
| Functions and control-flow graph  | `aflj`, `agfj`               |
| Decoded operands and ESIL         | `agfj` + `aoj`               |
| Registers and calling conventions | `drpj`, `afcrj`              |
| Signatures and local variables    | `afsj`, `afvj`               |
| Symbols and strings               | `isj`, `izj`                 |
| Raw literals and byte payloads    | `p8`                         |
| Type definitions and layouts      | `tj`, `tfj`, `tsj`, `tej`    |
| Exceptions and runtime metadata   | `iwj`, `icj`, plugin queries |

**Radare2Client** normalizes the replies and caches metadata.

An existing r2 analysis session supplies the starting facts.

# Decode facts

--font=block --markdown --source:Instruction
enrichment|../src/r2/Radare2Client.ts --source:Decoded operation
parsing|../src/analysis/DisassemblyParser.ts --source:ESIL lifting and
architecture facts|../src/analysis/IRBuilder.ts|../src/arch/ArchUtils.ts
--notes:Schematic ARM64 load, not captured aoj output. The operation class,
widths, branch/call targets, conditions and OPEX operands provide decoded facts.
DisassemblyParser prefers a complete structured operand list and retains text
parsing as a lower-confidence fallback. Radare2Client merges agfj and aoj
operations by address, rejecting byte/size mismatches. ESIL describes effects,
while drpj provides widths and overlapping register views. Native and
VM-specific adapters supplement generic ESIL where required, including delay
slots and Dalvik references. pdfj is fetched for assembly display; the normal
lifter consumes agfj/aoj operations rather than parsing a printed pdf listing.

## One instruction, complementary descriptions

```text
   disassembly     ldr w0, [x1, #4]

   decoded op      load; 4-byte memory access
   OPEX operands   destination w0; base x1; offset 4
   ESIL effects    4,x1,+,[4],w0,=
   register facts  w0 is a 32-bit view of x0
```

Decoded facts describe **what the operands refer to**. ESIL describes **what the
instruction does**.

IRBuilder combines both, preserving widths and side effects.

# Types + DWARF

--font=block --markdown --source:Signatures, type store and address
links|../src/r2/Radare2Client.ts|../src/r2/TypeAliases.ts --source:Source
prototypes and
layouts|../src/r2/NativePrototype.ts|../src/structurer/TypedMemoryAccess.ts
--source:DWARF signature regression|../test/native-signature-test.ts --notes:The
decompiler consumes DWARF-derived facts that r2 has already imported; it does
not parse DWARF sections itself. Function signature recovery begins with afsj,
with an aft fallback, and can overlay exact supported native source prototypes
from afij or an address-linked tfj entry. fcnlink keys in r2's type store
associate function addresses with exact type keys, avoiding guesses from
sanitized symbol names. afvj contributes named storage facts, while type-store
fallbacks recover typedefs and struct fields omitted by tsj. Known prototypes
constrain calls and return values. Unsupported source signatures remain
conservative; debug information is optional and cannot restore arbitrary
optimized-away code. Symbols, runtime metadata and usage-based inference remain
available on stripped binaries when present.

## Debug information enters through r2 metadata

```text
DWARF / debug info         type DB / analyst declarations
         ╲                         ╱
          r2 functions, variables, type store
                           │
          signatures, names, layouts, callable types
                           │
           IR facts and AST type constraints
```

Source types can explain **which parameter or field** a value is. An instruction
width alone only describes the accessed bits.

With fewer facts, recovery relies more on ABI and usage inference.

# CFG first

--font=block --markdown --source:Switch recovery and graph
normalization|../src/passes/SwitchRecoveryPass.ts|../src/analysis/CFGNormalizer.ts
--source:Graph construction and delayed control
flow|../src/analysis/IRBuilder.ts|../src/analysis/DelayedControlFlow.ts
--notes:These steps happen inside IRBuilder before the configured engine passes.
SwitchRecoveryPass consumes r2 switch metadata and has bounded fallback recovery
for supported patterns. CFGNormalizer repairs successors, materializes bounded
missing near targets and supported disconnected exception handlers, and records
provenance. Exception handlers remain separate region metadata rather than being
inserted as ordinary conditional edges. Trap-guard elision is an existing
normalization heuristic, so the normalized graph is not an untouched copy of the
machine CFG. DelayedControlFlow samples branch/call operands and orders
supported MIPS/SPARC delay-slot effects before committing transfers. This slide
is an architectural overview, not a claim of complete indirect-jump or exception
recovery.

## Control flow precedes value analysis

```text
agfj blocks + jump/fail + switch / exception metadata
                           │
SwitchRecoveryPass         recover case targets
                           │
CFGNormalizer              repair and materialize edges
                           │
IRBuilder                  link IRBasicBlock objects
                           │
                  predecessors / successors
```

Later analyses follow these edges to merge values and find loops.

Exception regions retain their own boundaries and handlers.

# ESIL

--font=block --markdown --source:ESIL parser and
examples|../src/r2/esil.ts|../doc/esil.md|../doc/esil-examples.md --notes:The
example is an illustrative ESIL expression with a register assignment. ESIL
operand ordering matters: do not extrapolate the addition example to subtraction
or division without checking pop order.

## Evaluable Strings Intermediate Language

```text
   operation             x0 = x1 + 4

   ESIL                  4,x1,+,x0,=
                         │  │ │  │ └─ assign
                         │  │ │  └─── destination
                         └──┴─┴────── expression stack

   lifted IR             Assign(x0, Add(x1, Const(4)))
```

Architecture plugins supply semantics that the lifter can reuse.

# Lift expressions

--font=block --markdown --source:ESIL parser|../src/r2/esil.ts --source:Parser
documentation|../doc/esil-parser.md --source:Lossless lifting
checks|../test/lossless-lifting-test.ts

```text
   tokens → stack of expressions → ordered effects

   arithmetic       + - * / & | ^ shifts
   memory           loads and stores with widths
   assignment       register and memory destinations
   conditions       branches and conditional effects
```

The parser builds expressions instead of evaluating the binary.

**Keep operand order, access width, and side effects.**

Unsupported tokens must remain visible as incomplete lifting.

# Keep effects

--font=block --markdown --source:Core IR nodes|../src/ir/IR.ts --source:IR
construction|../src/analysis/IRBuilder.ts --notes:Schematic IR, not a verbatim
debug dump. IRInstruction can retain multiple effects, with source ranges and
decoded facts. This is an expression/effect IR in a CFG, not a mandatory SSA
representation. Incomplete ESIL lifting quarantines understood fragments and
retains unknown effects; analyses must invalidate unsafe facts at opaque
barriers. The engine returns coverage diagnostics for instructions with unlifted
tokens, subject to supported syscall recovery. Address links, instruction
boundaries and effects remain available to later passes.

```text
   IRFunction
     └─ IRBasicBlock
          ├─ instructions and source addresses
          ├─ ordered expressions / assignments / calls
          └─ predecessor / successor links

   one instruction  ───►  more than one observable effect
```

Address ranges connect the explanation back to the binary.

Unknown effects stay explicit and stop unsafe value propagation.

# Pass order

--font=block --markdown --source:Optimization and analysis passes|../src/passes/
--source:Default configuration and pass
order|../src/utils/Config.ts|../src/engine/Decompiler.ts --source:CIL stack
recovery and AST
construction|../src/analysis/CilStackRecovery.ts|../src/analysis/Structurer.ts
--notes:Order shown follows decompileFunction: the ir hook, configured IR passes
in list order, ReachingDefs analysis, CIL stack recovery for C# only,
LoopRecovery analysis, coverage diagnostics, then Structurer. Default configured
rewrites contain only ConstProp; reaching definitions and loops are separately
enabled by default. ConstProp folds and propagates within each basic block.
MemLift forwards proven same-slot memory values within a block, with alias and
effect barriers; it is not general stack-variable reconstruction. DCE removes
proven dead register writes conservatively. Structurer performs additional AST
cleanup under separate settings such as deadcode, so that setting is not
equivalent to selecting the DCE IR pass. Analyses return snapshots and loop
descriptions rather than replacing the function with a new representation.

## Rewrites and analyses have different jobs

| Stage, in execution order   | Result                                 |
| --------------------------- | -------------------------------------- |
| Configured IR rewrites      | Simplified instructions / expressions  |
| ReachingDefs                | Incoming register and stack snapshots  |
| CIL stack recovery, C# only | VM stack operations become expressions |
| LoopRecovery                | Natural-loop descriptions from CFG     |
| Structurer                  | AST built using IR and analysis facts  |

Default rewrite: **ConstProp**. Optional: **MemLift**, **DCE**.

ConstProp folds known values. MemLift forwards memory values. DCE removes proven
dead register writes.

```text
pdqe.passes=ConstProp,MemLift,DCE
```

Reaching definitions and loop analysis have separate switches.

# Track values

--font=block --markdown --source:Reaching
definitions|../src/passes/ReachingDefsPass.ts --source:Call facts and
recovery|../src/analysis/CallSiteAnalyzer.ts|../src/structurer/CallArgRecovery.ts
--notes:Illustrative register sequence. ReachingDefsPass iterates block
input/output maps and records incoming snapshots for registers and simple stack
memory slots at instruction addresses. At joins, unequal values merge to
unknown; repeated iteration propagates facts through loops, with a bounded
iteration count. Register reads can refer to the entry value or a specific
earlier instruction, preserving historical meaning. Overlapping register writes
honor widths. Native calls invalidate ABI-clobbered facts; Dalvik calls preserve
virtual registers. This is intraprocedural value tracking, not full symbolic
execution or a whole-program proof.

```text
x0 = x1 + 4       x0 uses the old value of x1
x1 = x8 + 8       this does not rewrite that history
call f            caller-saved registers may change
```

- Iterate block inputs and outputs along CFG edges
- Merge conflicting values to **unknown** at joins
- Record an incoming register / stack snapshot per instruction

Call recovery reads these snapshots at the call instruction.

# Find loops

--font=block --markdown --source:Loop recovery|../src/passes/LoopRecoveryPass.ts
--source:Loop synthesis|../src/structurer/LoopSynthesizer.ts --notes:Diagram of
a reducible loop, not a claim that every backward jump is a natural loop.
Recovering for syntax also needs compatible initialization and iteration facts.
Optimizations may remove a source loop entirely.

```text
entry / initialization
         │
  ┌──► header ─────► exit
  │      │ condition
  │      ▼
  └──── body
    back edge
```

Identify a loop region; recover its condition and updates.

Emit `for`, `while`, or `do/while` when the facts support it. An unrolled loop
may have no loop left to recover.

# Call recovery

--font=block --markdown --source:Call-site facts and argument
recovery|../src/analysis/CallSiteAnalyzer.ts|../src/structurer/CallArgRecovery.ts|../src/structurer/CallSiteFact.ts
--source:Structurer integration|../src/analysis/Structurer.ts
--notes:Illustrative ARM64 call with a known two-argument prototype, not
captured output. Structurer builds call-site facts before mapping instructions
into high-level calls. Recovery combines snapshots, per-callee
calling-convention storage, prototypes, stack arguments and backward scans where
needed. The resulting fact retains target, arguments, result storage, source
address, confidence/provenance and consumed setup instructions. Runtime facts
can additionally explain Objective-C messages, JNI table dispatch and supported
closure/callback layouts. Consumed assignments are removed only through the
relevant recovery paths. Unknown targets and unproven callable layouts retain
lower-level representations. A register name by itself does not identify a
source variable or argument.

## Machine storage becomes source arguments

```text
   at the call       x0 = text; x1 = 7

   ABI facts         arguments arrive in x0, x1
   prototype         emit(const char *, int)
   value snapshots   recover text and 7 at this address

   AST call          emit(text, 7)
```

Call facts retain the **target, arguments, and result storage**, with source
addresses and the evidence used to recover them.

Runtime metadata can also explain receivers and hidden context.

# ControlFlow

--font=block --markdown --source:Structurer|../src/analysis/Structurer.ts
--source:Control-flow synthesis|../src/structurer/ControlFlowSynthesizer.ts
--source:Expression and instruction
mapping|../src/structurer/ExprMapper.ts|../src/structurer/InstructionMapper.ts
--notes:Structurer coordinates mapping and many recovery helpers rather than
applying one universal structuring algorithm. It assembles function/local/type
facts, recovers call-site facts, maps instruction effects through
ExprMapper/InstructionMapper, then runs region synthesis and AST fixups. The
intermediate statement list still contains labels and gotos. Supported switch,
CFG diamond, loop and exception recovery use their corresponding facts, with
special ordering for exception handlers and subsequent cleanup. ASTFixup and
related helpers fold assignments, propagate proven temporary values and remove
consumed setup/dead artifacts. The diagram groups these operations conceptually;
source ordering includes later fixups and additional synthesis. Heuristics need
branch/select or metadata evidence. Two calls in straight-line code do not prove
if/else, and unresolved flow may remain as gotos.

## Structurer coordinates mapping and region recovery

```text
IR + value snapshots + loop / switch / exception facts
                           │
ExprMapper + InstructionMapper    expressions and statements
                           │
flat AST                          labels, branches, calls
                           │
region synthesizers               if / loop / switch / try
                           │
AST fixups                        simplify proven temporaries
```

Branch and metadata evidence justify the recovered constructs.

Unresolved flow can remain as **`goto`**.

# AST+types

--font=block --markdown --source:High-level AST|../src/ast/HighLevelAST.ts
--source:Type propagation and
provenance|../src/analysis/TypePropagator.ts|../src/analysis/TypeProvenance.ts
--source:Typed memory access rewriting|../src/structurer/TypedMemoryAccess.ts
--notes:Schematic field load across representations, not a verbatim IR/AST dump.
Assume a 4-byte load that supplies the function's result, a parameter p of type
Point *, and a layout with an int32_t y at byte offset 4. TypePropagator seeds
declarations/signatures, gathers usage and prototype constraints, then iterates
data-flow inference. Weak ABI-width defaults can be refined; known declarations
supply stronger evidence. TypedMemoryAccess runs afterward using r2 struct
layouts and element sizes, rewriting supported raw dereferences into fields or
arrays. The source renderer prints the resulting AST construct. The same offset
alone is insufficient to name y.

## One load through the abstraction layers

```text
IR effect          load32(x1 + 4)
structured AST     return *(p + 4)
type / layout      p: Point *; int32_t y at byte offset 4
typed AST          return MemberAccess(p, "y")
C renderer         return p->y;
```

Declarations and call prototypes constrain type propagation. Weak ABI-width
guesses can become semantic pointer types.

**Field names need both a pointer type and a matching layout.**

# Final stages

--font=block --markdown --source:AST preparation and engine
result|../src/engine/Decompiler.ts --source:Renderer selection and Kotlin
preparation|../src/codegen/Renderers.ts|../src/codegen/KotlinCodeGenerator.ts
--source:Output and export policy|../src/main.ts --notes:This is the actual
ordering after structure(): the ast hook, selected C++ runtime/catch-dispatch
recovery, TypePropagator, typed-memory rewriting, Hermes for-in recovery when
applicable, Vala semantics when selected, renderer construction, prepareFunction
if implemented, then beforeRender. Runtime semantics also occur earlier in
lifting and call/statement mapping. Kotlin prepareFunction mutates the AST
through idiom recovery and caches renderer facts. The engine returns IR, AST,
snapshots, loops, diagnostics, language/client context and the prepared renderer
without printing or exporting. The command layer invokes custom rendering or
generateFunction, decorates source when requested and performs metadata export.
Some renderers retain metadata resolvers, so printing can still consult
cached/client facts.

## Preparation continues after structuring

```text
structured AST + ast hook
     │  selected C++ runtime recovery
TypePropagator
     │  typed field / array rewriting
     │  selected Hermes / Vala recovery
renderer.prepareFunction
     │  e.g. Kotlin safe calls and string templates
beforeRender hook
     │
generateFunction       source text or structural document
```

The engine returns **AST + IR + analysis facts + diagnostics** and a prepared
renderer. The command layer handles output.

# r2 round trip

--font=block --markdown --source:Metadata export|../src/export/r2export.ts
--source:Output policy and configuration|../src/main.ts|../src/utils/Config.ts
--notes:Export is enabled by default for ordinary commands and occurs after
rendering; scripts must opt in explicitly. R2Exporter writes recovered function
names with afn, function signatures with afs, types for existing tracked r2
variables with afvt, and AST annotations with CCu. Display names and language
types are converted to C-compatible forms for r2, with conservative fallbacks
for unsupported types. Synthesized register-only locals are not exported as r2
variables. These updates support subsequent analyst work and analysis; export
itself does not schedule another decompilation or automatically rerun
interprocedural analysis. The code block contains literal commands because
ordinary pdq modifies session metadata when export is enabled.

## Recovered knowledge returns to the workspace

| Recovered fact                 | r2 update |
| ------------------------------ | --------- |
| Function name                  | `afn`     |
| Function signature             | `afs`     |
| Types of existing r2 variables | `afvt`    |
| Address-linked AST annotations | `CCu`     |

```text
pdqe.export=true     # enabled for ordinary pdq
pdq                  # render, then export metadata
pdqe.export=false    # disable export
```

The result includes readable output and reusable analysis facts.

# JSON + sexp

--font=block --markdown --source:Structural output
contract|../doc/structured-output.md --source:Shared schema and
renderers|../src/codegen/StructuredAST.ts|../src/codegen/StructuredCodeGenerator.ts
--notes:Both renderers serialize the same recovered high-level AST, not IR or
CFG. Check schemaVersion and tolerate extra fields. These language settings use
the common pipeline, without Kotlin-specific recovery. pdqj is a separate
codemeta wrapper with name, address and code. pdql emits consecutive documents
rather than a JSON array. Scheme output is data for read, never eval; Guile
needs r6rs-hex-escapes enabled for control characters.

## Reuse the recovered structure

```text
   pdqe.lang=json
   pdq main > /tmp/main.ast.json

   pdqe.lang=sexp
   pdq main > /tmp/main.ast.scm
```

- One versioned schema: **reflow-ast**, **schemaVersion: 1**
- Named nodes, expressions, types, and address ranges
- JSON for **Python / jq**; s-expressions for **Scheme / Lisp**

External tools can inspect structure without parsing source text.

**`pdqj` wraps rendered code; `pdqe.lang=json` exports the AST.**

# AST visitors

--font=block --markdown --source:Visitor and script
API|../doc/scripting.md|../src/api/index.ts --source:Call-report
example|../examples/scripts/call-report.ts --source:Exported call
fields|../src/codegen/StructuredAST.ts --notes:The JavaScript snippet is a
complete plain-JavaScript hook for a pdq. script. visitAst traverses children;
accept alone dispatches one node. The jq query runs in a shell after exporting
main.ast.json on the previous slide. It recursively selects call nodes and
retains arguments and source address ranges. External tools implement their own
traversal over serialized data; engine visitors operate on live AST classes.
Indirect calls can have a callee expression, so func alone is not always a
resolved target.

## Visit calls inside the engine

```js
pdq.on("beforeRender", ({ ast }) => {
  pdq.ast.visitAst(ast, {
    visitCall(call) {
      console.log(call.func, call.addrRange);
    },
  });
});
```

## Query the exported tree with jq

```sh
jq '.root | .. | objects | select(.kind == "call") |
    {func, callee, args, addrRange}' /tmp/main.ast.json
```

Build call reports, match arguments, or feed your own analyzer.

# Script plugins

--font=block --markdown --source:Script API and
lifecycle|../doc/scripting.md|../src/api/Script.ts --source:Runnable
examples|../examples/scripts/README.md --notes:Scripts load synchronously
through r2.fload into the existing VM. Registrations apply only to this
invocation; ordinary pdq uses the built-in pipeline afterward. JavaScript needs
no engine rebuild. TypeScript examples compile to IIFE JavaScript with make -C
examples/scripts build. AST hooks reuse analysis snapshots and must treat IR and
analyses as read-only. Metadata export is off by default for scripts. The
command shown is literal, not executed by the viewer.

## Extend one decompilation

```text
pdq. examples/scripts/call-report.js
```

| Hook           | Available structure                        |
| -------------- | ------------------------------------------ |
| `ir`           | Lifted instructions before analysis passes |
| `ast`          | Structured AST and analysis snapshots      |
| `beforeRender` | Typed AST after language preparation       |

Use visitors to inspect or rewrite; select a custom renderer to return a report
instead of source.

Examples: call reports, rotate recovery, argument matching.

**Edit a script, rerun it. No decompiler rebuild.**

# Zero divisors

--font=block --markdown --source:Zero-divisor
detector|../examples/scripts/detect-zero-division.ts|../examples/scripts/detect-zero-division.md
--source:Instruction fixture|../test/bin/scripts/detection.c --notes:The ir
visitor records division/remainder expressions and original divisors before
simplification, skipping instructions with unknown effects. The ast hook
resolves zero constants, architectural zero registers, sign extensions and known
incoming register values using existing snapshots. Unknown divisors and memory
loads are not reported. Duplicate address/operation pairs are suppressed.
Guarded expressions can produce findings; the detector does not prove
reachability. ARM64 integer division by zero returns zero, while x86 integer
division faults. Do not execute the fixture to demonstrate a crash.

## Find a known zero divisor

```text
   ARM64 fixture:    sdiv w0, w1, wzr

   ir hook          collect division / remainder expressions
        │           keep the original divisor and address
        ▼
   ast hook         consult incoming register snapshots
        │           is the divisor known to be zero?
        ▼
   JSON renderer    report instruction address + operation
```

Reuse the engine's value analysis for a focused binary query.

**A zero-divisor finding does not prove a reachable crash.**

# Script demo

--font=block --markdown --source:Demo target and
script|../examples/scripts/Makefile|../examples/scripts/detect-zero-division.ts
--source:Integration
contract|../test/bin/scripts/script-detect-zero-division.yaml --notes:Captured
on Darwin ARM64 with make -C examples/scripts detect-zero-division on
2026-10-22; the contract passed. This target builds the example scripts and
analyzes the native fixture without executing it. It assumes make has built
reflow.r2.js. The harness builds native source fixtures in test/.build without
overwriting committed binaries. Addresses vary by build. On x86, idiv can yield
division and remainder findings at one address. To query another binary, load
reflow.r2.js, analyze, select a function and invoke pdq.
examples/scripts/detect-zero-division.js. Unknown divisors produce no finding,
not a safety proof.

## Run the zero-divisor detector

From the repository root, after **`make`**:

```sh
make -C examples/scripts detect-zero-division
```

Captured ARM64 report:

```json
{
  "function": "dbg.divide_by_zero",
  "findings": [
    { "address": "0x100000334", "operation": "division" }
  ]
}
```

In your own r2 session, select a function and run:

```text
pdq. examples/scripts/detect-zero-division.js
```

# More than syntax

--font=block --markdown --source:Semantic composition in
pipeline|../src/main.ts|../src/analysis/Structurer.ts --source:Engine
preparation|../src/engine/Decompiler.ts --source:Runtime
modules|../src/semantics/

```text
   changing braces                    recognizing a protocol

   if (...) { ... }                   null test + getter
   if ...: ...                              │
                                            ▼
                                       user?.name
```

We have both shared renderers and language-specific recovery.

Selecting a language can change lifting, ABI interpretation, runtime
recognition, types, and idiom reconstruction.

**The output language is part of the analysis.**

# 11 langs

--font=block --markdown --source:Backend selection|../src/codegen/Renderers.ts
--source:Code generators|../src/codegen/ --notes:Eleven source-language
generator classes, plus structural JSON and s-expression renderers, with
different levels of recovery. Python renders recovered behavior rather than
lifting Python bytecode. Java/Kotlin examples here use Dalvik/DEX; Java
class-file parity is not claimed. Vala recovery can use explicitly configured
GIR/VAPI bindings to explain supported lowered C/GLib patterns.

| Output            | Particular knowledge or role                   |
| ----------------- | ---------------------------------------------- |
| C / Python        | Shared AST rendering                           |
| C++ / Objective-C | Methods, objects, runtime calls                |
| Swift             | ABI, strings, types, ownership helpers         |
| Dart              | Tagged values, pool references, signatures     |
| C#                | CIL stack and managed metadata                 |
| Java / Kotlin     | Dalvik lifting and language idioms             |
| JavaScript        | Hermes bytecode semantics                      |
| Vala              | C/GLib lowering and optional GIR/VAPI bindings |

**Implemented paths have different depths of coverage.**

# Swift values

--font=block --markdown --source:Swift ABI recovery|../src/semantics/SwiftABI.ts
--source:Small-string regression|../test/bin/swift/swift-classify.yaml
--notes:The diagram describes supported small-string representations and a
two-register return, not every Swift String layout. The classify fixture has an
actual language=swift integration contract. Trap handling and unsigned range
comparisons are separately checked.

## One source value can occupy two registers

```text
 return word 0          return word 1
┌──────────────┐       ┌──────────────────┐
│ string bytes │       │ bytes + tag/size │
└──────┬───────┘       └────────┬─────────┘
       └──────────┬─────────────┘
                  ▼
               "small"
```

Swift ABI recovery combines the words into one expression.

The small-string tag distinguishes a literal from an integer.

# Swift Protos

--font=block --markdown --source:Swift runtime
classification|../src/semantics/SwiftRuntime.ts --source:Swift mangling and
interop|../src/semantics/SwiftMangling.ts|../src/semantics/SwiftInterop.ts
--source:Configurable runtime elision|../src/utils/Config.ts|../src/structurer/
--notes:Elision is a readability choice and is configurable. Recognized
ownership/exclusivity helpers may be hidden; meaningful calls must remain.
Recovery of selected SwiftUI state patterns does not imply general SwiftUI
reconstruction.

```text
mangled names          → module / type / method clues
retain + release       → ownership bookkeeping
beginAccess/endAccess  → exclusivity bookkeeping
runtime metadata       → type constraints
```

Recover the value and call semantics before rendering Swift.

Recognized helper noise can be hidden for readability.

```text
pdqe.lang=swift
pdqe.elide.arc=false
```

# ObjC and JNI

--font=block --markdown --source:Objective-C message
recovery|../src/semantics/ObjectiveCMessage.ts|../src/semantics/ObjectiveCRuntime.ts
--source:JNI recovery|../src/analysis/JNICallResolver.ts|../src/semantics/JNI.ts
--source:CoreFoundation types|../src/semantics/CoreFoundation.ts
--notes:Schematic examples. Objective-C receiver/selector/argument facts come
from message-send analysis. JNI indirect calls require a valid function-table
slot and ABI interpretation; not every indirect call through a pointer is JNI.

```text
   objc_msgSend(receiver, selector, value)
                       │
                       ▼
             [receiver setTitle:value]

   indirect call through JNIEnv table
                       │ known slot + signature
                       ▼
             named JNI call with typed arguments
```

Calling conventions and runtime tables explain opaque calls.

# Dart+Flutter

--font=block --markdown --source:Dart renderer and
types|../src/codegen/DartCodeGenerator.ts|../src/semantics/DartTypes.ts
--source:r2flutter facts|../src/r2/Radare2Client.ts --source:Dart regression
contracts|../test/dart-codegen-test.ts --notes:Exact expression examples are
from renderer contracts. Object-pool and signature recovery depend on facts
exposed by r2flutter. This is not a general Dart snapshot parser. Arithmetic
constants remain raw when interpreting them as tagged integers would be
ambiguous.

```text
tagged small integer     30 → 15 /* smi 0x1e */
object-pool reference       → string / method / type
compressed pointer          → decompress(...)
recovered signature         → Dart parameter types
```

**Tags describe values; offsets still describe memory.**

Smi decoding is context-sensitive, not "divide every number".

```text
pdqe.lang=dart
pdqe.dart.smi=false
```

# CIL:il2cpp

--font=block --markdown --source:CIL evaluation-stack
recovery|../src/analysis/CilStackRecovery.ts --source:CSharp types and
generator|../src/semantics/CSharpTypes.ts|../src/codegen/CSharpCodeGenerator.ts
--source:CIL checks|../test/cil-stack-recovery-test.ts --notes:Illustrative CIL
sequence. The pass runs before generic loop recovery so evaluation-stack
bookkeeping is not mistaken for a source iterator. Recovery tracks stack state
across CFG edges and uses metadata for source expressions.

```text
ldarg.0       []          → [a0]
ldc.i4.1      [a0]        → [a0, 1]
add           [a0, 1]     → [a0 + 1]
ret           [a0 + 1]    → return a0 + 1;
```

The CIL evaluation stack is a VM protocol.

Recover it across basic blocks, then use method, field, and array metadata to
form source expressions.

Select this path with **`pdqe.lang=csharp`**.

# Java on DEX

--font=block --markdown --source:Dalvik
lifting|../src/semantics/Dalvik.ts|../src/semantics/DalvikParser.ts --source:DEX
strings and metadata|../src/r2/Radare2Client.ts --source:Java
renderer|../src/codegen/JavaCodeGenerator.ts --notes:The illustration is the
common invoke/move-result relationship, not a verbatim disassembly. The lifter
also handles wide register pairs, reference producers, casts and array payloads.
DEX strings can need direct MUTF-8 decoding rather than only izj.

```text
   invoke method(args)     ┐
   move-result v0          ┘-→  v0 = method(args);

   new-instance + <init>    -→  new Type(args)
   field / array op         -→  obj.field / array[index]
```

Dalvik lifting supplements ESIL where VM facts matter: wide pairs, references,
descriptors, strings, array payloads.

Virtual-register preservation differs from a native call ABI.

Select Java with **`pdqe.lang=java`**.

# Exception regions

--font=block --markdown --source:DEX exception
synthesis|../src/semantics/DalvikExceptions.ts --source:Kotlin pipeline
notes|../doc/kotlin.md --source:Exception synthesis
checks|../test/exception-synthesizer-test.ts --notes:Illustrates a supported DEX
finally idiom. The pass checks catch-all rethrow behavior and copies of cleanup
along exits before recognizing finally. The syntax is not inferred from the
visual placement of a few calls.

```c
protected region       try {
     │                     work();
     ├─ normal exit    } finally {
     └─ handler            cleanup();
          rethrow      }
```

Try-table metadata gives the region boundaries and handlers.

A rethrowing catch-all plus matching cleanup on the exits can justify `finally`
and removal of duplicated cleanup.

**Exceptional control flow needs its own evidence.**

# Kotlin nulls

--font=block --markdown --source:Kotlin idiom
recovery|../src/semantics/Kotlin.ts|../src/semantics/KotlinRuntime.ts
--source:Actual safe-call integration
contract|../test/bin/kotlin/kotlin-safe-call.yaml --notes:The result shown is
the output shape required by the maybeLength DEX fixture. The parameter name can
vary. Nullability and Intrinsics processing supply evidence; the renderer does
not simply replace Java punctuation.

```text
null test + length call + merge temporary
                      │
                      ▼
fun maybeLength(s: String?): Int = s?.length ?: -1
```

- `Intrinsics` can recover parameter names and null checks
- Guard patterns recover safe calls and Elvis expressions
- Type checks can recover safe casts

Same DEX lifter as Java, plus Kotlin-specific idiom recovery.

# Kotlin idioms

--font=block --markdown --source:Kotlin recovery and
codegen|../src/semantics/Kotlin.ts|../src/codegen/KotlinCodeGenerator.ts
--source:Template integration
contract|../test/bin/kotlin/kotlin-string-template.yaml --source:Kotlin
implementation guide|../doc/kotlin.md --notes:The template example is the
contracted shape of greet. The loop is an explanatory example of supported
iterator/range recovery, not the exact captured output of that function.
Rewrites use liveness and iterate to a fixpoint.

```kotlin
fun greet(name: String?): String = "Hello, ${name ?: "world"}!"

for (i in start until end) {
    visit(i)
}
```

StringBuilder chains → templates; iterator protocols → loops.

Properties, `when`, defaults, arrays, and monitor pairs also have recovery
paths. Liveness guards temporary elimination.

Select Kotlin with **`pdqe.lang=kotlin`**.

# Hermes JSVM

--font=block --markdown --source:Hermes semantics|../src/semantics/Hermes.ts
--source:JavaScript renderer|../src/codegen/JavaScriptCodeGenerator.ts
--source:Hermes semantic checks|../test/hermes-semantics-test.ts --notes:Scope
is Hermes HBC and decoded OPEX facts. This is not a claim to decompile V8,
JavaScriptCore or every JS engine. SaveGenerator can relate to async or
generator behavior, so classification needs function context.

```text
HBC decoded operands + OPEX
         │
         ├── strict equality vs loose equality
         ├── property names and call frames
         ├── parameter and closure facts
         └── property enumeration → for (... in ...)
```

ESIL models machine effects; VM facts retain JS distinctions.

The semantic layer turns those distinctions into AST nodes.

Select JavaScript with **`pdqe.lang=js`**.

# C++ objects

--font=block --markdown --source:C++
semantics|../src/semantics/CPlusPlus.ts|../src/semantics/CPlusPlusTypes.ts
--source:C++ renderer|../src/codegen/CPlusPlusCodeGenerator.ts --source:Method
and field integration
contracts|../test/bin/cpp-fields/cpp-fields.yaml|../test/bin/cpp-method-calls/cpp-method-calls.yaml
--notes:Method receiver recovery and typed exceptions have concrete paths. Full
class declaration reconstruction and arbitrary vtable/class-layout recovery
remain incomplete. Example is schematic; do not label it captured output.

```text
receiver + method metadata       → this->method(args)
member layout + typed access     → this->field
exception runtime + region facts → typed catch clauses
```

Use object and ABI facts to explain the lowered calls.

Select C++ with **`pdqe.lang=cpp`**.

Class layout and complete declaration recovery still have gaps.

# Evidences

--font=block --markdown --source:Contract
harness|../test/README.md|../test/harness/ --source:Swift string
example|../test/bin/swift/swift-classify.yaml --source:Kotlin safe-call
example|../test/bin/kotlin/kotlin-safe-call.yaml --notes:No aggregate accuracy
score is claimed. Contracts can assert preservation, absence of artifacts and
acceptable structural alternatives. broken specs report XFAIL and successful
ones can report XPASS. Platform conditions and missing binaries can skip a
fixture.

```text
source + existing binary + function selection
                      │
                     pdq
                      │
       human-readable contract on the output
```

- Preserve literals, calls, conditions, and side effects
- Reject spurious registers, gotos, or malformed output
- Allow equivalent `if`, ternary, or `switch` structures
- Keep known failures visible in the corpus

Still experimental: incomplete ESIL, difficult control flow, partial layouts,
and uneven runtime coverage need more fixtures.

# Native demo

--font=block --markdown --label:demo --gotokey:b:internals --source:Swift
classify fixture|../test/bin/swift/swift-classify.yaml --notes:Commands below
are literal, not automatically executed on redraw. Run from this repository in a
second terminal, or press : in the viewer and open the fixture explicitly. The
offset is tied to this committed fixture. Expected facts: zero/small/big
strings, String return, range condition, no tag integer. Actual rendering is
authoritative.

## One function, two explanations

```sh
r2 -i reflow.r2.js test/bin/swift/swift-basics-darwin-arm64
```

```text
aaa
s 0x100000c2c
pdf
pdqe.lang=swift
pdq
```

Find **"zero" / "small" / "big"** in the recovered result. Then inspect the
paired machine values that encode them.

# DEX demo

--font=block --markdown --source:Existing Kotlin
fixture|../test/bin/kotlin/kotlin-safe-call.yaml --source:Existing template
fixture|../test/bin/kotlin/kotlin-string-template.yaml --notes:Literal commands.
The safe-call method is at 0xc5c and greet is at 0xcfc in the existing
sample.dex. Run aa before seeking. Selecting Java and then Kotlin reruns the
appropriate pipeline; these are different source recovery choices, not just a
formatter toggle.

```sh
r2 -i reflow.r2.js test/bin/kotlin/sample.dex
```

```text
aa
s 0xc5c
pdqe.lang=java
pdq
pdqe.lang=kotlin
pdq
```

Expected Kotlin shape: **`s?.length ?: -1`**.

Bonus: seek `0xcfc` for the greeting string template.

# AI at work

--font=block --markdown --source:Development workflow and fixture
contracts|../AGENTS.md|../test/README.md|../doc/design.md --notes:AI-assisted
development is distinct from executing pdq. The presenter supplies the intended
behavior and reviews the results. New samples should be built separately; do not
overwrite the committed binary corpus. No model-specific attribution or
quantitative productivity claim is intended.

## Tests, design, and samples

| Use AI for                        | Keep grounded in                             |
| --------------------------------- | -------------------------------------------- |
| Tests and regression contracts    | Behavior that must survive decompilation     |
| Design and implementation ideas   | The pipeline, runtime facts, and code review |
| Small source samples and variants | Compiler output and inspected binaries       |

```text
describe the behavior → generate a sample → inspect the lowering
```

AI helps build the decompiler. `pdq` runs the implemented analyses.

**The source, binary, and reviewed contract decide correctness.**

# THE LOOP

--font=block --markdown --gotokey:b:home --source:Project
repository|https://github.com/radareorg/rade --source:Build and review
loop|../AGENTS.md|../test/README.md --notes:This is the AI-assisted development
loop, not a language model invoked by pdq. Give the assistant a failing
function, intended behavior and relevant code/runtime facts; review proposed
changes and compare the result to the binary. Run focused checks first and the
broader suite before accepting a change. Keep committed binary fixtures intact.
Press b to revisit the naming question.

## The AI-assisted development loop

```text
failing function + expected behavior + runtime facts
                      │
                      ▼
       AI proposes a fix and a regression contract
                      │
                      ▼
     build → decompile → compare with source / binary
                      │
               review the difference
                ╱               ╲
          still wrong          correct
               │                  │
          feed back          broader checks
               └── repeat         └── keep the fixture
```

# Questions?

--font=block --markdown --label:closing --gotokey:b:home --source:Project
repository|https://github.com/radareorg/rade --notes:Close with audience
questions and invite suggestions for a memorable project name. pdq meant quick;
rade, ralift and Reflow are working names, with no final choice. Press b to
return to the opening slide.

## Help us find a good name

```text
       pdq = quick

       rade    ralift    Reflow    ???
```

The decompiler is taking shape. **The name is still open.**

**What would you call it?** Suggestions from the audience?

Thank you! **pancake** · radare2 · NowSecure

https://github.com/radareorg/rade
