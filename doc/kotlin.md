# Kotlin and Dalvik support

`pdqe.lang=kotlin` (alias `kt`) renders DEX methods as Kotlin source. It shares
the Dalvik lifter with `pdqe.lang=java` and adds an idiom-recovery pass that
reverses what kotlinc lowers into plain JVM bytecode.

## Pipeline

1. **Dalvik lifting** (`src/semantics/Dalvik.ts`, wired from `IRBuilder`)
   - radare2 decodes DEX and provides ESIL, but several facts have no
     machine-level spelling. `parseDalvikOp` reads the decoded instruction text
     and `liftDalvikOp` rebuilds IR for: 64-bit register pairs (`*-long`,
     `*-double`, `const-wide`, `move-wide`), compares (`cmp-long`,
     `cmpl-float`), conversions, and reference producers (`new-instance`,
     `new-array`, `filled-new-array`, `fill-array-data`, `const-string`,
     `const-class`, `instance-of`, `check-cast`, field and array access). Those
     become `OpaqueValueExpression` nodes that constant propagation never folds.
   - Constants are typed from their first use in the block
     (`inferDalvikConstantType`): a `const-wide` consumed by `mul-double` is a
     double, one passed to an `F` parameter is a float, and so on.
   - `const-string` pointers are decoded straight from the DEX
     (`Radare2Client.getDexStringAt`, MUTF-8), because `izj` lists only some
     strings. `fill-array-data` payload tables are read with `pxj`.
   - Returns take their value from the instruction (`return vN`); `invoke` +
     `move-result` pairs fold into one assignment; `cmp` + `if-xxz` pairs fold
     into one comparison (`ConditionRecovery.dalvikBranchCondition`).
   - Dalvik calls clobber no registers (`IRFunction.callsPreserveRegisters`).
2. **Exceptions** (`src/semantics/DalvikExceptions.ts`)
   - The DEX try table is structured on the flat statement list before if/else
     synthesis. Handler bodies are resolved through the `move-exception; goto`
     trampolines; a rethrowing catch-all whose body is copied onto every exit of
     the region is recognized as `finally` and the copies are removed.
3. **JVM method layout** (`src/semantics/JavaTypes.ts`)
   - Java and Kotlin use `jvmFunctionLayout` to identify the receiver and map
     source parameters to DEX registers. A `long` or `double` occupies two
     slots but contributes one parameter. `CallSiteAnalyzer` applies
     `dalvikArguments` to explicit DEX registers. JVM stack values already
     represent whole arguments. `logicalArgs` separates the receiver.
4. **Kotlin idioms** (`src/semantics/Kotlin.ts`)
   - `Intrinsics.checkNotNullParameter(v, "name")` names parameters (and the
     `<this>` receiver of extension functions); other intrinsics fold into `==`,
     `+`, `!!` and `throw UninitializedPropertyAccessException`.
   - StringBuilder chains become string templates; `new`/`<init>` pairs become
     constructor calls; `new-array` + element stores become array literals.
   - Getters and setters become property access. Recovery recognizes
     `Companion` and `INSTANCE` fields. A call to `x$default` can omit
     trailing constant placeholders when one mask and the receiver layout
     establish which arguments have defaults.
   - Null idioms: `x ?: y`, `x?.f()`, `x as? T`; boolean temporaries fold back
     into conditions; guard chains and switches render as `when`, with subjects,
     grouped labels (`2, 3 ->`), ranges (`in 4..9 ->`) and `is T`.
   - Liveness (`deadAfter`) decides when a register write is dead and when a
     single-use temporary can be inlined. Two rounds expose further folds.
     An unused array still evaluates any effectful elements.
5. **Optional loop recovery** (`src/semantics/JvmLoops.ts`)
   - `prepareKotlinFunction` runs `recoverJvmLoops` after idiom recovery and
     before collecting locals. The pass replaces matched iterator and array
     loops with `LoopType.ForIn` nodes. After jump cleanup and script hooks,
     `jvmRanges` reads the final bounds and strides for both rendering passes.
     Return nullability also comes from the final body on each render.
   - Callers supply a liveness check and reserved names. An index read after
     the loop must survive. A store to `xs[i]` must keep its index. Java leaves
     this pass disabled to preserve ordinary counted loops.
6. **Rendering** (`src/codegen/KotlinCodeGenerator.ts`)
   - Java and Kotlin use `JvmAllocations` per block to pair pending allocations
     with constructor calls. Each renderer supplies its own declaration syntax.
   - `src/ast/BranchPatterns.ts` recognizes returning guards, else-if chains and
     exhaustive switches that assign one local. Kotlin uses these read-only
     helpers to choose statement or expression forms of `when`.
   - Registers become `val`/`var` locals typed from the values written to them;
     a register recycled for another type becomes another local (`v3`, `v3_2`).
     Hoisting happens only when a nested write is read outside its block. The
     body is rendered twice so unread pure writes can be dropped.
   - The renderer spells ranges with `until`, `..`, `downTo` and `step`, and
     prints recovered element loops as `for (x in iterable)`. When lowering a
     counted loop to `while`, a `continue` reaches the update after cleanup.
   - `monitorRegion` requires a matching release of the acquired local before
     emitting `synchronized(x) { }`. Unmatched operations remain explicit
     `monitorEnter` and `monitorExit` calls.

Set `REFLOW_KOTLIN_TRACE=<function substring>` to print the AST after every
idiom pass for one function.

## Building test programs

Android Studio bundles everything needed to turn Kotlin into DEX:

```sh
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
KOTLINC="/Applications/Android Studio.app/Contents/plugins/Kotlin/kotlinc/bin/kotlinc"
AJAR=~/Library/Android/sdk/platforms/android-34/android.jar
D8=~/Library/Android/sdk/build-tools/36.0.0/d8
"$KOTLINC" -cp "$AJAR" -d classes Sample.kt
"$D8" --lib "$AJAR" --output dex $(find classes -name '*.class')
r2 -i r2dq.r2.js -qc 'aa; pdqe.lang=kotlin; pdql' dex/classes.dex
```

`test/bin/kotlin/` holds two such programs with their sources, the DEX files and
YAML specs comparing the Kotlin source against the rendered output.
