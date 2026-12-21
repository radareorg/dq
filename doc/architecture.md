# r2dq architecture map

Follow a function from [plugin entry](#plugin-entry-points) through
[input and lifting](#inputs-and-architectures),
[analysis](#one-function-through-the-engine) and
[rendering](#renderers-and-outputs). To change one invocation, start with
[script hooks](#scripts-and-hooks). Paths in diagrams are relative to `src/`
unless they start with `cfabric/` or `examples/`.

## Plugin entry points

```mermaid
flowchart TD
    R["radare2 core · pdq"] --> JS["make · r2dq.r2.js<br/>main.ts + r2plugin.ts"]
    R --> Hybrid["make cfabric<br/>cfabric/plugin.ts + bridge.c"]
    Hybrid --> VM["Private JS engine<br/>cfabric-engine.ts"]
    JS --> Cmd["commands.ts · pdq"]
    VM --> Cmd
    Cmd --> Config["pdqe · utils/Config.ts"]
    Cmd --> Select["Resolve targets and options"]
    API["TypeScript caller<br/>api/index.ts"] --> Engine["engine/Decompiler.ts"]
    Select --> Engine
    R --> Native["make cfabric-native<br/>cfabric/native.ts"]
    Native --> Leaf["cfabric/leaf.ts<br/>Single-block return expression"]
```

The [Makefile](../Makefile) builds alternative hosts. The hybrid plugin exposes
host services and [native analysis reads](../src/r2/NativeAnalysis.ts) to the
same [command handler](../src/commands.ts) as the JS plugin. The experimental
[native plugin](../cfabric/native.ts) has its own command handler and a limited
ARM64 and SysV AMD64 path. It has no fallback to the full pipeline.

In the full engine, `pdq` selects the current function or a target. `pdql`
accepts an ordered list or iterates all discovered functions. The
[public API](../src/api/index.ts) exposes these selections as `decompileAt`,
`decompileMany` and `decompileAll`. Use `decompileFunction` with an existing
`IRFunction` and client to enter after lifting.

## Inputs and architectures

Start with an analyzed radare2 session. Run the desired analysis, such as `af`
or `aaa`, before `pdq`. The [client](../src/r2/Radare2Client.ts) reads the
session through the [radare2 interface](../src/r2/RadareInterface.ts).
[MetadataContext](../src/r2/MetadataContext.ts) manages shared metadata reads.

```mermaid
flowchart TD
    R["radare2 analysis"] --> Graph["Functions and CFG<br/>aflj · agfj · afbj"]
    R --> Ops["Instructions and ESIL<br/>agfj · aoj"]
    R --> Facts["Variables, strings, types<br/>afvj · izj · signatures"]
    R --> Profile["Register profile and ABI<br/>arch/ + r2/ConventionDatabase.ts"]
    Graph --> CFG["analysis/CFGNormalizer.ts"]
    Ops --> ESIL["r2/esil.ts · EsilParser"]
    Ops --> Special["Target-specific lifts<br/>semantics/"]
    Profile --> Arch["ArchModel per function<br/>analysis/FunctionArchitecture.ts"]
    CFG --> Build["analysis/IRBuilder.ts"]
    ESIL --> Build
    Special --> Build
    Facts --> Build
    Arch --> Build
    Build --> IR["ir/IR.ts · IRFunction<br/>basic blocks, edges, instructions, expressions"]
```

This diagram shows dependencies. [IRBuilder](../src/analysis/IRBuilder.ts)
coordinates normalization and lifting. The control-flow graph (CFG) supplies
edges, while ESIL describes instruction effects. A target-specific lift can
supplement or replace ESIL. [ArchModel](../src/arch/ArchUtils.ts) binds register
roles, widths, aliases and calling conventions to a function. Its profile also
guides later passes and call recovery.

### Where to look for target-specific behavior

There is no fixed CPU allowlist. Coverage depends on the register profile,
decoded operands, ESIL and available metadata. These are the main special cases
in [semantics/](../src/semantics/) and [analysis/](../src/analysis/).

| Input                                       | Implementation and responsibility                                                                                                                                           |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ARM and AArch64                             | `ArmPredicates.ts`, `ArmVfp.ts`, `Arm64FloatEsil.ts`, `Arm64Frame.ts`, `Arm64Remainder.ts` and [jump tables](../src/passes/Arm64JumpTable.ts)                               |
| x86-64 and M68k                             | `X86Remainder.ts` recovers remainder idioms. `M68k.ts` handles 68k instruction semantics.                                                                                   |
| MIPS and SPARC                              | `DelayedControlFlow.ts`, `MipsDelaySlots.ts` and `SparcDelaySlots.ts` model [delay slots](delay-slots.md).                                                                  |
| STM8, V850 and Xtensa                       | `Stm8.ts`, `Firmware.ts`, `Xtensa.ts` and `XtensaLoops.ts` cover instruction fallbacks and hardware loops. `Hardware.ts` reads optional [device descriptions](firmware.md). |
| BPF and Solana                              | `Bpf.ts` lifts branches. `Solana.ts` supplies runtime-specific recovery.                                                                                                    |
| AMD microcode, SIMT and instruction packets | `AmdUcode.ts`, `Simt.ts` and `InstructionPacket.ts` consume specialized instruction data.                                                                                   |
| DEX / Dalvik                                | `DalvikParser.ts` and `Dalvik.ts` recover references and wide values. `DalvikExceptions.ts` structures handlers. See [Kotlin](kotlin.md).                                   |
| JVM and .NET CIL                            | `JvmStackRecovery.ts` and `CilStackRecovery.ts` recover operand stacks for Java/Kotlin and C# respectively.                                                                 |
| Hermes bytecode                             | `Hermes.ts` recovers JavaScript constructs such as `for…in`.                                                                                                                |

A runtime can span several stages. For example, on ARM64, Swift uses
[ABI rules](../src/semantics/SwiftABI.ts),
[witness metadata](../src/r2/SwiftWitnesses.ts) and
[recovery before and after structuring](../src/semantics/SwiftRecovery.ts).
Other starting points include [Go](go.md), [C++](cplusplus.md),
[Objective-C](../src/semantics/ObjectiveCMessage.ts),
[Rust](../src/semantics/Rust.ts), [Dart](../src/semantics/DartRuntime.ts),
[IL2CPP](../src/semantics/Il2CppRuntime.ts) and [Vala](vala.md).

## One function through the engine

[Decompiler.ts](../src/engine/Decompiler.ts) orders the work. The invocation
shares analysis options and metadata across the selection. Each function gets
its own IR, analysis results and abstract syntax tree (AST).

```mermaid
flowchart TD
    IR["IRFunction"] --> H1(["ir hook"])
    H1 --> Pass["Configured IR passes<br/>passes/"]
    Pass --> Values["Go values when selected<br/>Reaching definitions and address recovery"]
    Values --> Stack["JVM or CIL stack recovery when applicable"]
    Stack --> Loops["Loop analysis"]
    Loops --> Struct["analysis/Structurer.ts<br/>IR + snapshots + loops → FunctionNode"]
    Struct --> H2(["ast hook"])
    H2 --> Types["Runtime rewrites and analysis/TypePropagator.ts"]
    Types --> Refine["Typed memory, language recovery<br/>and optional inlining"]
    Refine --> Prep["Renderer preparation and goto handling"]
    Prep --> H3(["beforeRender hook"])
    H3 --> Result["Decompilation<br/>IR, AST, analyses, diagnostics and renderer"]
    classDef hook fill:#e0f2fe,stroke:#0369a1,color:#0c4a6e
    class H1,H2,H3 hook
```

- **IR passes** run in `pdqe.passes` order. The default is `ConstProp`.
  [MemLift and DCE](../src/passes/) are also available. Reaching definitions and
  loop analysis have separate switches. They supply snapshots and loop
  information to the structurer.
- **Control flow** lives in [Structurer.ts](../src/analysis/Structurer.ts) and
  [structurer/](../src/structurer/). Start with `InstructionMapper.ts` and
  `ExprMapper.ts` for individual statements, `CallArgRecovery.ts` for calls, and
  the if/else, loop, switch and exception synthesizers for regions.
- **Types and diagnostics** attach to the
  [high-level AST](../src/ast/HighLevelAST.ts). The engine records incomplete
  lifts before structuring and checks residual jumps, unknown values and opaque
  effects after the final hook. See
  [reading incomplete output](../README.md#reading-incomplete-output).

## Scripts and hooks

```mermaid
sequenceDiagram
    participant C as commands.ts
    participant S as api/Script.ts
    participant D as Decompiler
    participant O as SourceRenderer
    C->>S: pdq. file.js · load and register once
    C->>D: Decompile current function with hooks
    D->>S: ir · before passes
    D->>S: ast · before type propagation
    D->>S: beforeRender · prepared AST
    D-->>C: Decompilation
    alt Script registered a renderer
        C->>S: Render result
        opt Script calls renderDefault
            S->>O: Generate built-in output
            O-->>S: Code
        end
        S-->>C: Source or report
    else Built-in renderer
        C->>O: Render prepared AST
        O-->>C: Code and optional line addresses
    end
```

[ScriptSession](../src/api/Script.ts) injects the `pdq` API into a synchronous
JavaScript file. Registrations last for one invocation. Change the CFG in `ir`,
rewrite statements in `ast`, or annotate typed calls in `beforeRender`. Later
hooks do not rerun earlier analyses. Use `pdq.setRenderer` to replace the
output. See [hook types](../src/engine/Hooks.ts),
[script examples](../examples/scripts/) and the
[build and loading guide](scripting.md).

## Renderers and outputs

`pdqe.lang` selects both language-specific recovery and a generator.
[Renderers.ts](../src/codegen/Renderers.ts) normalizes names, selects the
generator and defines `SourceRenderer`, which tracks headers across functions.
The diagram groups all 15 choices by implementation in
[codegen/](../src/codegen/).

```mermaid
flowchart LR
    Factory["createRenderer"] --> C["CCodeGenerator · c"]
    C --> Cpp["CPlusPlusCodeGenerator · cpp"]
    C --> Obj["ObjectiveCCodeGenerator · objc"]
    C --> Vala["ValaCodeGenerator · vala"]
    Factory --> JVM["JvmCodeGenerator"]
    JVM --> Java["JavaCodeGenerator · java"]
    JVM --> Kotlin["KotlinCodeGenerator · kotlin"]
    Factory --> Other["Individual generators"]
    Other --> Native["SwiftCodeGenerator · swift<br/>GoCodeGenerator · go<br/>RustCodeGenerator · rust"]
    Other --> More["DartCodeGenerator · dart<br/>CSharpCodeGenerator · csharp"]
    Other --> Dynamic["PythonCodeGenerator · python<br/>JavaScriptCodeGenerator · javascript"]
    Factory --> Tree["StructuredCodeGenerator"]
    Tree --> JSON["JSONCodeGenerator · json"]
    Tree --> Sexp["SExpressionCodeGenerator · sexp"]
```

The C, JVM and structured branches show inheritance. The other generators
implement the [code generator interface](../src/codegen/codegen.ts)
independently. The factory recognizes `c++` and `cxx` for `cpp`, `objective-c`
for `objc`, `kt` for `kotlin`, `js` for `javascript` and `cs` for `csharp`.

| Consumer            | Choose                                           | Result                                                                                                                            |
| ------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Terminal            | `pdq`, `pdqc`                                    | Source, optionally with includes or imports                                                                                       |
| Assembly comparison | `pdqa`, `pdqo`                                   | [Side-by-side assembly](../src/codegen/AssemblyView.ts) or [line offsets](../src/codegen/LineAddresses.ts) where available        |
| GUI such as iaito   | `pdqj`                                           | JSON envelope with name, address, rendered code and optional diagnostics                                                          |
| AST tools           | `pdqe.lang=json` or `pdqe.lang=sexp`, then `pdq` | [Structured AST](structured-output.md) with node address ranges, one document per function                                        |
| radare2 session     | `pdqe.export=true`                               | [R2Exporter](../src/export/r2export.ts) writes names, signatures, variable types and comments. [Analysis export](analysis-export.md) can also fill missing storage and instruction facts |

For example, `pdqe.lang=json` followed by `pdqj main` puts the AST document
inside the envelope's `code` string. Use `pdq main` to read that document
directly. Metadata export is independent of printing. It defaults to disabled for
ordinary commands. Scripts opt in with `pdq.exportMetadata = true`.
