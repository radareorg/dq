ZIG ?= zig
ARCHS = riscv32 mipsel powerpc
LEVELS = O2 Os
CFLAGS = -shared -fPIC -nostdlib -fno-stack-protector -fno-sanitize=all -Wl,-s

all: $(foreach a,$(ARCHS),$(foreach o,$(LEVELS),$(a)-$(o).so))

%.so: word.c
	$(ZIG) cc -target $(firstword $(subst -, ,$*))-linux-musl -$(lastword $(subst -, ,$*)) $(CFLAGS) -o $@ $<

.PHONY: all
