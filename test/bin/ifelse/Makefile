all: ifelse-linux-x64 ifelse-darwin-arm64

ifelse-linux-x64: ifelse.c
	zig cc -target x86_64-linux-gnu -O0 -o $@ $<

ifelse-darwin-arm64: ifelse.c
	zig cc -target aarch64-macos -O0 -o $@ $<
