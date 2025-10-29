all: loop-for-linux-x64 loop-for-darwin-arm64

loop-for-linux-x64: loop-for.c
	zig cc -target x86_64-linux-gnu -O0 -o $@ $<

loop-for-darwin-arm64: loop-for.c
	zig cc -target aarch64-macos -O0 -o $@ $<
