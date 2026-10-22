# Zig 0.17; build only new fixtures, never overwrite the committed binaries.
all: exit-linux-x86 exit-linux-x64 exit-linux-mips exit-linux-arm64

exit-linux-x86: exit-negative.c
	zig cc -target x86-linux-gnu -O1 -o $@ $<

exit-linux-x64: exit-negative.c
	zig cc -target x86_64-linux-gnu -O1 -o $@ $<

exit-linux-mips: exit-negative.c
	zig cc -target mips-linux-musleabi -O1 -o $@ $<

exit-linux-arm64: exit-negative.c
	zig cc -target aarch64-linux-gnu -O1 -o $@ $<
