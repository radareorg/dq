# Inline Linux syscalls

r2dq recovers inline kernel calls separately from C function calls. A syscall
number, a C symbol with the same name, and a libc wrapper are different
evidence. In particular, a raw `mmap` result is a machine word carrying either
an address or an error; importing libc's pointer return type loses that
distinction.

## Metadata and conventions

The active radare2 OS/architecture selects the syscall table. Current radare2
exposes its metadata with `asj`, or a filtered array with `asj <number>`:

```
[{"name":"socket","swi":128,"num":41,"args":3,"sargs":"ixx domain type protocol"}]
```

`args` is the declared arity. The first `sargs` token is r2's display format;
the remaining tokens are argument names. Formats such as `i`, `p`, `z` and `x`
are coarse display hints, not complete C prototypes. r2dq reads the table once
per client instead of parsing `as` output, which reads debugger registers and
memory and can contain commas inside printed strings.

The syscall-number register comes from `arn SN`. `tccj` supplies argument and
result locations, and `tcck` supplies clobbers and stack layout. An explicit
`anal.syscc` takes precedence over the dedicated syscall convention. An absent
syscall convention does not justify assuming C argument registers.

| Linux ABI | Number | Result | Arguments                        | Extra result/error state                 |
| --------- | ------ | ------ | -------------------------------- | ---------------------------------------- |
| i386      | eax    | eax    | ebx, ecx, edx, esi, edi, ebp     | raw kernel error value                   |
| x86-64    | rax    | rax    | rdi, rsi, rdx, r10, r8, r9       | rcx and r11 clobbered                    |
| AArch64   | x8     | x0     | x0 through x5                    | raw kernel error value                   |
| MIPS o32  | v0     | v0     | a0 through a3, then sp+16, sp+20 | a3 is the error flag; v1 can also change |

The MIPS numbers were checked against Zig's bundled musl
`mips-linux-musl/bits/syscall.h`. The previous r2 table contained several i386
numbers copied into the MIPS range: for example, mmap2 was 4192 instead of 4210.
Signal, thread, fstat64, fcntl64 and exit_group entries also needed correction.
Direct socket-family calls were missing.

The i386 `mmap` entry at number 90 is also distinct from `mmap2`: it accepts one
pointer to a six-field argument structure, rather than six register arguments.
r2's arity is corrected accordingly. The kernel's
[i386 syscall table](https://github.com/torvalds/linux/blob/master/arch/x86/entry/syscalls/syscall_32.tbl)
and
[old_mmap definition](https://github.com/torvalds/linux/blob/master/mm/mmap.c)
are the reference for this distinction. `old-mmap-x86` covers it separately from
the cross-architecture six-slot mmap fixtures.

## Dataflow and types

Every recognized kernel gate is an IR effect barrier, including instructions
whose ESIL is empty. With proven Linux convention metadata, reaching definitions
kill the listed result/clobber registers and invalidate memory facts while
preserving other registers. Without that evidence the transition stays opaque.

The structurer uses incoming snapshots rather than a scan through unrelated
basic blocks. It merges partial constant writes only when both the previous bits
and the new bits are known. This recovers the ragg2 x86-64 sequence
`xor eax,eax; ...; mov al,59; syscall` as `execve`, rather than `read`.
Adjacent, matching-width `push immediate; pop register` pairs also provide a
number when they belong to the same basic block. Their stack effects remain
visible; the recovery does not execute the code.

When only the low bits of an unresolved number are known, C pseudocode
labels that partial number with its width. The AST keeps the full register
in the argument list and leaves `syscall.number` unknown. The optional
`syscall.numberHint` carries the observed value and bit count for display.
Recompilation uses the actual argument.

A returning syscall defines its result register. This keeps a socket descriptor
alive when it is passed to `connect`, rather than replacing it with the later
syscall number. Stack-built structures remain memory when passed to kernel
calls, so their initialization is not discarded as unrelated scalar locals.
Known exit syscalls terminate the recovered path without inventing a result.

`LinuxSyscalls.ts` supplies a small set of stable parameter prototypes for exit,
socket/connect/bind/listen/accept, execve, close and dup2. Other calls keep
unknown parameter types rather than borrowing a same-named libc prototype. Raw
return values have the ABI's signed word width. This does not translate kernel
errors into libc's `-1`/`errno` convention.

Script visitors can inspect `CallExpr.callKind === "syscall"`, `returnStorage`,
`parameterTypes`, and `syscall.number`, `syscall.formats`,
`syscall.argumentNames`, and `syscall.errorRegister`. The public TypeScript
entry point also exports `SyscallInfo` and `SyscallConvention`.

## Socketcall vectors

Linux's 32-bit `socketcall` entry takes a selector and a pointer to a word
vector. r2dq uses the
[kernel selectors](https://github.com/torvalds/linux/blob/master/include/uapi/linux/net.h)
and
[argument counts](https://github.com/torvalds/linux/blob/master/net/socket.c) to
render a proven vector as its selected operation: `socketcall(1, args)` with
`{2, 1, 0}` becomes `socket(2, 1, 0)`.

Recovery is optional and local to at most 256 instructions in the same basic
block. Stack offsets use a stable anchor while the stack pointer moves. Complete
word stores, constants, copied pointers and scalar values still held in a live
register can supply arguments. Unknown stores, overlapping partial stores, calls
and opaque effects invalidate affected evidence. Kernel gates invalidate memory
facts. Incomplete vectors retain the raw `socketcall` form; there are no
debugger memory reads or assumptions about external memory.

Expanded calls keep `callKind: "syscall"`, the original syscall number and the
kernel return convention. `syscall.multiplexer` records
`{name: "socketcall", selector: 1}` for the example above. The multiplexer's
two-slot format and argument names are omitted because they do not describe the
expanded arguments. Stable parameter types follow the selected operation. The
original stack writes remain in the output.

## IPv4 hints

`ahi i` and `ahi 32` now select the same hint. The old numeric parser
interpreted 32 as base 36. `aoj`/`agfj` expose `immbase: 32` and `nword`; r2dq
carries the hint through IR constants, reaching definitions and typed literal
conversion. For a memory operand with a displacement, that displacement is
numeric token zero and the immediate value is token one.

For example, from the repository root:

```
r2 -N -q -i r2dq.r2.js -c 'aaa;s sym.syscall_socket;ahi1 i @ $$+33;pdq' test/bin/syscall-inline/inline-x64
```

The IP store renders as:

```
*(rsp + 4) = 0x100007f /* 127.0.0.1 */;
```

The value remains an integer. C uses an annotation; Python uses the equivalent
integer expression `(0x100007f, "127.0.0.1")[0]`, so an inline comment cannot
swallow the rest of a call or expression. Neither renderer turns an integer into
a string argument or invents an `inet_addr` call.

The annotation follows r2's existing numeric convention: least-significant octet
first. It is not automatic sockaddr decoding or a claim about the memory byte
order of a big-endian target. The fixtures separately initialize each sockaddr
in the target's byte order. A split immediate on ARM/MIPS also must not be
confused with a hint on the entire reconstructed value.

## Fixtures and remaining limits

`test/bin/syscall-inline` contains Zig-built x86-32, x86-64, AArch64 and both
MIPS byte orders, plus ragg2 exec and bind samples. See its README and Makefile
for generation commands. Existing test binaries are preserved and no sample is
executed by these tests.

The original ragg2 bind sample has an FPU-based decoder. Its encoded bytes
retain an explicit incomplete-lift diagnostic. `decode-bind.ts` verifies and
statically unpacks that particular wrapper, yielding a separate payload fixture.
The decoded payload recovers its initial socket and bind vectors. Its bind
vector pushes EAX as the address length; recovery preserves that actual value
rather than inventing a conventional sockaddr length. Calls whose numbers cannot
be proved at the gate retain generic `syscall(number, ...)` output. This work
also does not reconstruct sockaddr fields or automatically unpack arbitrary
self-modifying code.

Use radare2 git containing the metadata and convention changes from this work.
Run `make`, `make test`, or `make -C test integration FILTER=syscall` to check
the plugin. The corresponding r2 regressions are in `db/anal/syscalls` and
`db/cmd/cmd_ahi`.

Companion radare2 commits from this investigation:

- `a5623d3980`: syscall JSON arity and argument formats.
- `c0dae6ea80`: dedicated Linux syscall conventions.
- `d2744e53a6`: MIPS o32 syscall table corrections.
- `41e8067cad`: numeric IPv4 hint parsing.
- `e7f16b35ff`: syscall register clobbers and MIPS error storage.
- `3e382ba43f`: i386 old-mmap structure-pointer arity.
