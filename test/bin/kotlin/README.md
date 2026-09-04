# Kotlin/DEX fixtures

`sample.dex` and `more.dex` are committed DEX files compiled from `Sample.kt`
and `More.kt` with the Kotlin compiler and `d8` bundled with Android Studio
(kotlinc-jvm 2.2.20, build-tools 36.0.0, compiled against `android-34`). They
are analyzed in place; the test suite must not rebuild them. The `Makefile`
records the exact recipe for regenerating them deliberately.

The specs exercise the Dalvik lifter (`pdqe.lang=java`) and the Kotlin renderer
(`pdqe.lang=kotlin`): parameter names recovered from kotlinc's intrinsics,
string templates, `?:`/`?.`/`as?`, `when` with ranges and sealed subjects,
`for (x in ...)` over arrays, collections and progressions, try/catch/finally
and `synchronized` blocks.
