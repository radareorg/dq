# Native delay-slot fixtures

`sparc32-slots.o` is a SPARC V8 big-endian ELF32 object assembled from
`sparc32-slots.s` with LLVM 23.1.3. It has real instruction bytes, named ELF
functions and resolved function-local branch/call offsets. The integration specs
use the normal radare2 analysis and decompiler pipeline on any host.

SHA-256: `260cdc331d42580fa0de0a993a210f801fbaea400afbd5ebaaee82c24c801700`. The
contracts verify execution order and annulment. This assembly object has no
source parameter prototypes; the tests do not invent incoming arity.

The leaf examples deliberately avoid register-window rotation (`save` and
`restore`), which the initial SPARC adapter leaves opaque:

- `delay_sparc_call` saves its link register explicitly. Its call slot changes
  the first outgoing argument from 5 to 12 before calling the identity function.
- `delay_sparc_return_store` stores through its first outgoing register in the
  return slot; the store must precede the high-level return.
- `delay_sparc_branch_capture` compares the incoming value, then overwrites it
  in the branch slot. The branch must use the value before that overwrite.
- `delay_sparc_annul_store` executes its slot store only on the taken edge.
- `delay_sparc_annul_never` uses `ba,a`; its slot store never executes.

To reproduce without overwriting the checked-in fixture:

```sh
make -C test/bin/delay-slots reproduce \
  LLVM_MC=/opt/homebrew/opt/llvm/bin/llvm-mc
```

The default output is `/tmp/ralift-sparc32-slots.o`; `OUTPUT` can select another
new file. Once committed, do not regenerate the original object in place.
