# Rust samples

These fixtures use rustc 1.99.1 on Darwin arm64, edition 2024, optimization
level 1 and full DWARF. The dSYM bundles supply source prototypes; the binaries
also exercise ordinary symbol and instruction recovery. Existing fixtures must
not be overwritten when testing another compiler or optimization level.

The two hello programs cover a literal `println!`, a `&str` interpolation and
compile-time numeric formatting. `loop-functions.rs` has exactly three source
functions: `main`, `run`, and `step`. `inline(never)` retains the helper call;
`black_box` keeps the loop bound dynamic without adding another source function.

Initial compilation commands (recorded for reproducibility):

```sh
rustc --edition=2024 -C opt-level=1 -C debuginfo=2 --crate-name rust_hello hello.rs -o rust-hello-darwin-arm64
rustc --edition=2024 -C opt-level=1 -C debuginfo=2 --crate-name rust_hello_format hello-format.rs -o rust-hello-format-darwin-arm64
rustc --edition=2024 -C opt-level=1 -C debuginfo=2 --crate-name rust_loop_functions loop-functions.rs -o rust-loop-functions-darwin-arm64
```

From the repository root:

```sh
make
make -C test integration FILTER=rust
make -C test rust-runtime
```

The runtime check compiles the decompiled Rust and compares stdout with the
original executables. It separately compares negative, zero and positive loop
bounds and signed inputs to `step`. Generated sources and binaries go into
`test/.out/rust-runtime/`.

Rust's formatting ABI is unstable. Recovery currently recognizes the compact
two-word `fmt::Arguments` representation, literal tags, default/explicit-index
template placeholders and known scalar/string formatter functions. Unknown
layouts and formatting options retain their machine calls. See the compiler's
[formatting implementation](https://github.com/rust-lang/rust/blob/58cf8f9c3/library/core/src/fmt/mod.rs).
