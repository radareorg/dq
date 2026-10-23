# Build Solana (SBF) test programs with only what is installed on this machine.
#
#   make            -> bin/<name>.o   (eBPF/SBF objects, inspect with `r2 -a bpf`)
#   make sbf        -> bin/<name>.so  (deployable, needs Solana platform-tools)
#   make disasm     -> disassemble the objects with radare2
#   make clean
#
# Pipeline used by `make` (no Solana toolchain required):
#   1. rustc knows the `bpfel-unknown-none` target but ships no core for it, so
#      core is built from source: RUSTC_BOOTSTRAP=1 + -Z build-std=core.
#   2. That target is bitcode-only (rustc emits LLVM bitcode, not ELF), so the
#      bitcode is codegen'd with clang for bpfel -> real EM_BPF relocatable ELF.
#
# Why not all the way to .so: the final link needs a lld implementing Solana's
# R_BPF_64_32 syscall relocation. Upstream lld >= 21 dropped BPF, and llvm@16/17
# reject the relocation, so .so linking needs platform-tools (`cargo-build-sbf`).
# `make sbf` uses it when present.

PROGS  := hello accounts compute fail
BINS    = $(addprefix bin/,$(addsuffix .o,$(PROGS)))
TARGET  := bpfel-unknown-none
R2      := $(shell command -v r2 2>/dev/null)
CARGO   := cargo

# First clang that actually has the BPF backend (Apple clang does not).
CLANG ?= $(shell for c in /opt/homebrew/opt/llvm/bin/clang \
                            /opt/homebrew/opt/llvm@22/bin/clang \
                            /opt/homebrew/opt/llvm@21/bin/clang \
                            /opt/homebrew/opt/llvm@17/bin/clang; do \
            [ -x $$c ] && $$c -print-targets 2>/dev/null | grep -q ' bpf ' && \
              { echo $$c; break; }; done)

all: $(BINS)

bin/%.o: programs/%/src/lib.rs programs/%/Cargo.toml
	@[ -n "$(CLANG)" ] || { echo "no clang with BPF backend found"; exit 1; }
	@mkdir -p bin build
	RUSTC_BOOTSTRAP=1 $(CARGO) rustc -p $* --release -Z build-std=core \
		--target $(TARGET) -- --emit=obj=$(CURDIR)/build/$*.bc
	$(CLANG) -target bpfel -O2 -c build/$*.bc -o $@
	@printf '%-18s' $@; ls -l $@ | awk '{print $$5 " bytes"}'

# Deployable shared object, only possible with the Solana toolchain installed.
sbf:
	@command -v cargo-build-sbf >/dev/null || { \
	  echo "cargo-build-sbf not found. Install platform-tools:"; \
	  echo "  sh -c \"\$$(curl -sSfL https://release.anza.xyz/stable/install)\""; \
	  exit 1; }
	for p in $(PROGS); do \
	  ( cd programs/$$p && cargo-build-sbf --sbf-out-dir $(CURDIR)/bin ) || exit 1; \
	done
	@ls -l bin/*.so

disasm: all
	@[ -n "$(R2)" ] || { echo "radare2 not found"; exit 1; }
	for p in $(PROGS); do \
	  echo "=== bin/$$p.o"; \
	  $(R2) -q -a bpf -c 's sym.entrypoint; pd 20; q' bin/$$p.o; \
	done

check: all
	@for p in $(PROGS); do \
	  printf '%-12s ' $$p; \
	  /opt/homebrew/opt/llvm/bin/llvm-readelf -h bin/$$p.o | \
	    awk '/Machine/{m=$$2} /Type:/{t=$$2} END{printf "%s %s ", m, t}'; \
	  /opt/homebrew/opt/llvm/bin/llvm-readelf -S -W bin/$$p.o | \
	    awk '/] \.text /{printf "text=0x%s bytes ", $$7}'; \
	  /opt/homebrew/opt/llvm/bin/llvm-readelf -r bin/$$p.o | \
	    grep -c R_BPF | xargs printf "relocs=%s\n"; \
	done

clean:
	$(CARGO) clean 2>/dev/null || true
	rm -rf bin build

.PHONY: all sbf disasm check clean
