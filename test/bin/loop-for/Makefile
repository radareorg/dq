CFLAGS=-O1 -fno-unroll-loops

all: loop-for-linux-x64 loop-for-darwin-arm64

loop-for-linux-x64: loop-for.c
	zig cc -target x86_64-linux-gnu $(CFLAGS) -o $@ $<

loop-for-darwin-arm64: loop-for.c
	zig cc -target aarch64-macos $(CFLAGS) -o $@ $<
