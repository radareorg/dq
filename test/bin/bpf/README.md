# BPF to Rust checks

The four supplied `../../solana/bin/*.o` files are Rust programs compiled to
little-endian BPF ELF objects. The specs use their committed bytes directly;
normal test runs never rebuild them. They exercise Solana's named logging
imports, split `lddw` relocations, the five-argument ABI, null/error branches,
unaligned input and the compiler-folded sum 50,005,000.

`rust-loop-bpf.o` adds a dynamic loop and three retained source functions.
`rust-integers-bpf.o` checks negative ALU64 immediates, modular overflow, signed
branches and zero extension after ALU32 operations. The adjacent `.rs` files are
the exact sources, built with rustc 1.99.1 and Homebrew LLVM 22:

```sh
# CORE and BUILTINS name the build-std rlibs already produced in test/solana.
rustc --crate-type=lib --edition=2021 --target=bpfel-unknown-none \
  --extern core="$CORE" --extern compiler_builtins="$BUILTINS" \
  -L dependency="$DEPS" -C opt-level=2 --emit=llvm-bc=/tmp/sample.bc loop.rs
clang -target bpfel -O2 -c /tmp/sample.bc -o /tmp/new-loop-bpf.o
```

Use a new output path when trying another toolchain; preserve existing fixtures.

From the repository root:

```sh
make
make -C test integration FILTER=bpf
make -C test bpf-runtime
```

The runtime checker compiles the recovered Rust on the host and compares its
return values and syscall logs with native builds of the original Rust sources.
It covers null and unaligned inputs, high-bit account counts, loop bounds,
`u64::MAX`, signed comparisons and 32-bit truncation. It does not run a Solana
VM. Generated output is saved under `test/.out/bpf-runtime/`.

BPF register values without source prototypes render as `u64`; signed branch
instructions retain explicit signed casts. Local call arity comes from the
callee's incoming-register access facts, and unused source parameters cannot be
reconstructed. Named `sol_log_` strings are recovered only from bounded readable
UTF-8 bytes. Other imports and unrecognized operations remain explicit.

These are EM_BPF relocatable objects, not deployable Solana shared libraries.
The regressions do not establish full support for versioned sBPF v2/v3 opcodes,
Rust SDK account deserialization or arbitrary runtime ABIs. Use the updated
sibling radare2: this work fixes its BPF immediates, branches, relocation sites
and argument-register conversion.
