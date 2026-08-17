CFLAGS=-O1 -fno-unroll-loops

all: loop-while-linux-x64 loop-while-darwin-arm64

loop-while-linux-x64: loop-while.c
	zig cc -target x86_64-linux-gnu $(CFLAGS) -o $@ $<

loop-while-darwin-arm64: loop-while.c
	zig cc -target aarch64-macos $(CFLAGS) -o $@ $<
