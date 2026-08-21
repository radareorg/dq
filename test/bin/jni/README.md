# JNI fixtures

These committed AArch64 Android ELF binaries are analyzed in place; the test
suite must not rebuild them.

- `jni-o0-android-arm64.so` and `native-methods-android-arm64.so` come from
  radare2's `test/bins/elf/jni` corpus. The latter exercises the current
  `anal/jni` JNINativeMethod-table metadata.
- `image-processing-util-android-arm64.so` and `renderscript-android-arm64.so`
  come from the sibling JNI sample corpus used by radare2's `JNITODO.md`. They
  exercise real JNIEnv and JavaVM dispatch, including mixed GPR/SIMD JNI
  arguments.

The YAML specs intentionally assert semantic calls and types instead of whole
golden files so harmless radare2 analysis drift does not obscure JNI
regressions.
