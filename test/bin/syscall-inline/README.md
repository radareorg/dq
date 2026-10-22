# Inline syscall fixtures

`ragg-exec-x64` is generated with:

```
ragg2 -a x86 -b 64 -k linux -i exec -f elf -o ragg-exec-x64
```

It initializes EAX to zero, then writes the syscall number 59 to AL. The full
register value must be merged before looking up `execve`; using the earlier EAX
definition incorrectly produces `read`. Tests analyze these binaries without
executing them.

Build only missing fixtures with `make`; preserve the committed binaries.

The `inline-*` fixtures are Zig-built ELF binaries from `inline.S`, for x86-32,
x86-64, AArch64, MIPS o32 big endian and MIPS o32 little endian. Each contains
separate socket/connect, mmap, exit and IPv4 literal functions. Socket addresses
contain AF_INET, port 4444, loopback 127.0.0.1 and zero padding, in target byte
order. MIPS syscall arguments five and six are stored at sp+16 and sp+20.

`ragg-exec-x86` and `ragg-bind-x86` come directly from the named ragg2 Linux
plugins. The bind sample contains an FPU-based get-PC/XOR decoder. Static
analysis of its encoded bytes is a different task from decompiling its payload.
`decode-bind.ts` verifies that specific decoder, XORs its 21 payload words, and
asks ragg2 to wrap the result as `ragg-bind-decoded-x86`. Neither stage is
executed. The script refuses to overwrite an existing fixture.

Run `make -C test integration FILTER=syscall` from the repository root. Use a
radare2 build containing this investigation's syscall metadata and convention
changes. `make` here generates missing fixtures; targets intentionally have no
source prerequisites so normal test runs do not replace committed binaries.

`old-mmap-x86` uses i386 syscall 90 with one EBX pointer to a six-field stack
structure. It deliberately differs from the six-register mmap2 fixture.

`socketcall-x86`, `socketcall-mips` and `socketcall-mipsel` come from
`socketcall.S`. They contain complete socket and bind argument vectors, plus an
incomplete vector which must retain the raw multiplexer call. The x86 socket
vector uses pushes; MIPS uses explicit stores. Bind includes a stack sockaddr
and a stored pointer to it, so recovery must account for the vector's position
when rendering that pointer. MIPS sockaddr words follow target byte order;
word-vector expansion itself does not read bytes from the debugger.
