# solana — SBF test programs, built with local tools only

Four tiny Solana programs written in Rust (`no_std`, no `solana-program`
dependency, syscalls declared as plain `extern "C"`) for testing a Solana VM /
loader:

| program    | what it does                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------- |
| `hello`    | logs `Hello, Solana!` via `sol_log_`, returns success                                           |
| `accounts` | reads the account count from the serialized input, logs it with `sol_log_64_`, null-input check |
| `compute`  | sums 1..=10_000 and logs the result (CU meter / 64-bit arithmetic)                              |
| `fail`     | logs, then returns custom error code 42 (`InstructionError::Custom(42)`)                        |

Entrypoint ABI: ELF symbol `entrypoint`, `r1` = pointer to the serialized
`SolanaParameters`, return `u64` (0 = success).

## Build

```sh
make          # -> bin/{hello,accounts,compute,fail}.o   (EM_BPF ELF objects)
make check    # machine/type/text size/reloc count summary
make disasm   # radare2 -a bpf listing of each object
make clean
```

The pipeline needs nothing from Solana:

1. `rustc` (1.99 here) knows `bpfel-unknown-none` but ships no `core` for it, so
   core is compiled from source with `RUSTC_BOOTSTRAP=1 -Z build-std=core`
   (needs the `rust-src` component; first build may fetch `compiler-builtins`
   deps).
2. That target is bitcode-only — rustc emits LLVM bitcode, not ELF — so the
   bitcode is codegen'd with `clang -target bpfel -c`, giving a real
   `ELF64, EM_BPF` relocatable with `R_BPF_64_32` relocations against the
   syscall symbols (`sol_log_`, `sol_log_64_`). Apple clang has no BPF backend,
   the Makefile picks the first Homebrew llvm whose clang does.

## Why there is no `.so` yet

Deploying needs a linked shared object, and the linker must implement Solana's
`R_BPF_64_32` call/syscall relocation. On this machine:

- `lld` >= 21 (Homebrew `lld@22`, `rust-lld`): BPF support removed →
  `unsupported e_machine value: 247`.
- `llvm@16` / `llvm@17` `ld.lld`: BPF present, but the Solana call relocation is
  rejected (`unknown relocation (10)`,
  `relocation R_BPF_64_32 cannot be used
  against symbol 'sol_log_'`).

`make sbf` runs `cargo-build-sbf` per program (and writes `bin/*.so`) as soon as
platform-tools are installed:

```sh
sh -c "$(curl -sSfL https://release.anza.xyz/stable/install)"
make sbf
```

## Sample

```
$ make check
hello        EM_BPF REL text=0x30 bytes relocs=2
accounts     EM_BPF REL text=0x150 bytes relocs=5
compute      EM_BPF REL text=0x60 bytes relocs=3
fail         EM_BPF REL text=0x30 bytes relocs=2

$ make disasm
=== bin/hello.o
            0x08000040      1801000000..   lddw r1, 0x0     ; RELOC 64 .rodata
            0x08000050      b70200000e..   mov64 r2, 0xe
            0x08000058      85100000ff..   call 0xffffffff   ; R_BPF_64_32 -> sol_log_
            0x08000060      b700000000..   mov64 r0, 0x0
            0x08000068      9500000000..   exit
            0x08000070     .string "Hello, Solana!" ; len=14
```

## Decompiler regression checks

From the repository root, run `make`, then `make -C test integration FILTER=bpf`
and `make -C test bpf-runtime`. These commands consume the existing objects;
they do not rebuild this workspace. The runtime check compiles recovered Rust
and compares its logs and return values with the original sources on the host.
See [the BPF test notes](../bin/bpf/README.md) for coverage and limitations.
