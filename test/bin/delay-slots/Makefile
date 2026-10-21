LLVM_MC ?= llvm-mc
OUTPUT ?= /tmp/ralift-sparc32-slots.o

# Reproduce into a separate file; the checked-in fixture is immutable.
.PHONY: reproduce
reproduce:
	$(LLVM_MC) -triple=sparc-unknown-linux-gnu -filetype=obj sparc32-slots.s -o "$(OUTPUT)"
