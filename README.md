<img src="dqlogo.png" alt="dq logo" width="120" align="right">

[![CI](https://github.com/radareorg/dq/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/radareorg/dq/actions/workflows/ci.yml)

**dq is a decompiler for radare2.** Run `pdq` to turn the current function
into readable source, or `pdqa` to see the assembly alongside it. dq uses
radare2's instruction descriptions (ESIL) and your analysis to recover
function arguments, typed fields, loops and switches.

[Inputs](#what-can-i-decompile) · [Output languages](#choose-the-output) · [Commands](doc/commands.md) · [Documentation](doc/README.md)

## Quick start

```sh
r2pm -ci dq
```

Open your binary in a new radare2 session. Run `aaa` to analyze it, then
`pdq main` to decompile `main`. Use `pdqa main` to see the assembly alongside
the source, as in this [Hello World example](test/bin/hello-world/hello-linux-x64).

```text
0x1001470  |                                | int main(int argc, char ** argv) {
0x1001470  | push rbp                       |
0x1001471  | mov rbp, rsp                   |
0x1001474  | lea rdi, str.Hello_World       |
0x100147b  | call sym.imp.puts              |     puts("Hello World");
0x1001480  | xor eax, eax                   |
0x1001482  | pop rbp                        |
0x1001483  | ret                            |     return 0;
0x1001470  |                                | }
```

You can also pass an address, select several functions with `pdql`, or use
`pdq?` for help.

## What can I decompile?

| Input | Examples |
| --- | --- |
| Native programs and libraries | ELF, Mach-O, PE and [Amiga Hunk](doc/amiga.md) on targets including x86, x86-64, ARM, AArch64, MIPS, SPARC and M68k |
| [Firmware](doc/firmware.md) | Raw images with a memory map, including STM8, V850 and Xtensa. Load an SVD file to name device registers and bit masks. |
| Bytecode | Android DEX/Dalvik, JVM, .NET CIL and Hermes JavaScript bytecode |
| Other targets | BPF, Solana programs and AMD microcode |

dq is experimental. [Coverage](doc/architecture.md#inputs-and-architectures)
depends on the instructions radare2 can decode and the metadata available.
[Diagnostics](doc/commands.md#reading-incomplete-output) flag unresolved
branches, values and side effects by address.

## Choose the output

C is the default. You can also render C++, Objective-C, Swift, Go, Rust,
Vala, Java, Kotlin, C#, Dart, JavaScript, TypeScript and Python. Use `pdqe.lang=?` to
list the [language settings](doc/commands.md#output-languages).

The language setting guides recovery. For example, `pdqe.lang=swift` can
recover [protocol methods from stripped Mach-O metadata](doc/swift.md#stripped-swift-metadata).
With `pdqe.lang=kotlin`, DEX instructions can become [safe calls, string
templates and `when` expressions](doc/kotlin.md).

For tools, `pdqj` returns the rendered code and diagnostics as JSON.
For C output, `lineAddresses` has one entry per line of code. Each entry
is the hexadecimal instruction address of the statement or `null` when
there is no recorded origin. A trailing newline adds no extra entry.
The `stackLocations` array lists unambiguous named locals with their
native base register, signed byte offset and optional bit width.
Export the [syntax tree](doc/structured-output.md) as JSON or S-expressions,
or use [scripts](doc/scripting.md) to inspect calls, rewrite expressions
and build custom reports.

## Use the results

- **Refine the analysis.** dq reads symbols, signatures, calling conventions,
  debug types and runtime metadata. A struct layout can turn a load at an
  offset into a named field access. You can also supply [register hints
  and trace observations](doc/facts.md).
- **Bring findings back into radare2.** Decompilation is read-only by default.
  Preview missing types, globals and references with `pdq** main`. Use
  `pdqe.export=safe` before the next `pdq` to fill gaps, or save the commands
  from `pdq* main` for [replay in another session](doc/analysis-export.md).
- **[Recompile recovered code](doc/recompile.md).** Set `pdqe.recompile=true`
  for C, C++, Swift, Go, Java or Kotlin. The [round-trip tests](test/README.md#recompilation-roundtrips)
  rebuild examples and check their behavior. Other programs may need
  declarations, globals or libraries from the original project.
- **[Verify behavior with a solver](doc/contracts.md#run-inside-radare2).**
  With a solver-enabled radius2, check return values and register independence
  on supported AArch64 functions and simple RV64 arithmetic functions.
  On AArch64, `pdqvd` checks recovered expressions against the machine code.
  Proofs cover only the reported scope. A failed check can give a concrete
  counterexample. See `pdqv?` for contract inference and SMT query export.
