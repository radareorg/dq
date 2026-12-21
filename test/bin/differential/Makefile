# Rebuilds the committed objects. Not part of `make test`: the expectations in
# known.json belong to these exact bytes.
ZIG ?= zig
CFLAGS = -shared -fPIC -nostdlib -fno-stack-protector -fno-sanitize=all -Wl,-s
LEVELS = O0 O2 Os
ARCHS = x86_64 aarch64

all: $(foreach a,$(ARCHS),$(foreach o,$(LEVELS),$(a)-$(o).so))

%.so: differential.c
	$(ZIG) cc -target $(firstword $(subst -, ,$*))-linux-musl -$(lastword $(subst -, ,$*)) $(CFLAGS) -o $@ $<

.PHONY: all
