all: hello-linux-x64 hello-darwin-arm64

hello-linux-x64: hello.c
	zig cc -target x86_64-linux-gnu -O1 -o $@ $<

hello-darwin-arm64: hello.c
	zig cc -target aarch64-macos -O1 -o $@ $<
