# Targets are analysis fixtures; these commands generate files without running them.
all: old-mmap-x86 ragg-exec-x64 ragg-exec-x86 ragg-bind-x86 ragg-bind-decoded-x86 inline-x64 inline-x86 inline-arm64 inline-mips inline-mipsel socketcall-x86 socketcall-mips socketcall-mipsel

ragg-exec-x64:
	ragg2 -a x86 -b 64 -k linux -i exec -f elf -o $@

inline-x64:
	zig cc -target x86_64-linux-musl -nostdlib -static -Wl,-e,_start -Wl,--build-id=none inline.S -o $@

inline-x86:
	zig cc -target x86-linux-musl -nostdlib -static -Wl,-e,_start -Wl,--build-id=none inline.S -o $@

inline-arm64:
	zig cc -target aarch64-linux-musl -nostdlib -static -Wl,-e,_start -Wl,--build-id=none inline.S -o $@

inline-mips:
	zig cc -target mips-linux-musleabi -nostdlib -static -Wl,-e,_start -Wl,--build-id=none inline.S -o $@

inline-mipsel:
	zig cc -target mipsel-linux-musleabi -nostdlib -static -Wl,-e,_start -Wl,--build-id=none inline.S -o $@

ragg-exec-x86:
	ragg2 -a x86 -b 32 -k linux -i exec -f elf -o $@

ragg-bind-x86:
	ragg2 -a x86 -b 32 -k linux -i bind -f elf -o $@

ragg-bind-decoded-x86:
	deno run --allow-run=ragg2 --allow-read=. --allow-write=. decode-bind.ts

old-mmap-x86:
	zig cc -target x86-linux-musl -nostdlib -static -Wl,-e,_start -Wl,--build-id=none old-mmap-x86.S -o $@

socketcall-x86:
	zig cc -target x86-linux-musl -nostdlib -static -Wl,-e,_start -Wl,--build-id=none socketcall.S -o $@

socketcall-mips:
	zig cc -target mips-linux-musleabi -nostdlib -static -Wl,-e,_start -Wl,--build-id=none socketcall.S -o $@

socketcall-mipsel:
	zig cc -target mipsel-linux-musleabi -nostdlib -static -Wl,-e,_start -Wl,--build-id=none socketcall.S -o $@
