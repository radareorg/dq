# The test suite uses the committed objects without rebuilding them.
ZIG ?= zig
CFLAGS = -shared -fPIC -nostdlib -fno-stack-protector -fno-sanitize=all -Wl,-s
LEVELS = O0 O2 Os
ARCHS = x86_64 aarch64

all: $(foreach a,$(ARCHS),$(foreach o,$(LEVELS),$(a)-$(o).so))

%.so: differential.c
	$(ZIG) cc -target $(firstword $(subst -, ,$*))-linux-musl -$(lastword $(subst -, ,$*)) $(CFLAGS) -o $@ $<

.PHONY: all
