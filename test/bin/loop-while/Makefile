all: loop-while-linux-x64 loop-while-darwin-arm64

loop-while-linux-x64: loop-while.c
	zig cc -target x86_64-linux-gnu -O1 -o $@ $<

loop-while-darwin-arm64: loop-while.c
	zig cc -target aarch64-macos -O1 -o $@ $<
