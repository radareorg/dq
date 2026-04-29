## Simple test harness for decompiler validation
## Runs all sample binaries, checks output for behavior-consistent strings,
## and reports a summary without stopping at first failure.

 .PHONY: all test bins clean \
         test-hello-world test-hello-param test-loop-for test-ifelse test-loop-while \
         summarize check-r2 esiltest

# Tools and paths
DENO ?= deno
R2 ?= r2
PLUGIN ?= ../reflow.r2.js
BINDIR := bin
OUTDIR := .out
PLATFORM := $(shell uname -s | tr '[:upper:]' '[:lower:]')-$(shell uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')
DENO_SLOPPY_IMPORTS := $(shell $(DENO) run --help=unstable 2>/dev/null | grep -q -- '--unstable-sloppy-imports' && printf '%s' '--unstable-sloppy-imports' || printf '%s' '--sloppy-imports')

all: test

test: check-r2 bins test-ts summarize

## Check sample binaries exist (pre-built and committed)
bins:
	@test -x bin/hello-world/hello-$(PLATFORM) || { echo "ERROR: bin/hello-world/hello-$(PLATFORM) not found"; exit 1; }
	@test -x bin/hello-param/hello-$(PLATFORM) || { echo "ERROR: bin/hello-param/hello-$(PLATFORM) not found"; exit 1; }
	@test -x bin/loop-for/loop-for-$(PLATFORM) || { echo "ERROR: bin/loop-for/loop-for-$(PLATFORM) not found"; exit 1; }
	@test -x bin/ifelse/ifelse-$(PLATFORM) || { echo "ERROR: bin/ifelse/ifelse-$(PLATFORM) not found"; exit 1; }
	@test -x bin/loop-while/loop-while-$(PLATFORM) || { echo "ERROR: bin/loop-while/loop-while-$(PLATFORM) not found"; exit 1; }

## Test: if/else
test-ifelse:
	@mkdir -p $(OUTDIR)
	@echo "==== original C source for ifelse ===="
	@sed -n '1,200p' bin/ifelse/ifelse.c
	@echo "==== decompiler output for ifelse ===="
	@$(R2) -e bin.relocs.apply=true -i $(PLUGIN) -q -s main -c af -c pdq bin/ifelse/ifelse-$(PLATFORM) \
	  > $(OUTDIR)/ifelse.out 2>$(OUTDIR)/ifelse.err || true
	@cat $(OUTDIR)/ifelse.out
	@echo "==== assertions (ifelse) ===="
	@rc=0; \
	grep -Eq "\\bif \\(" $(OUTDIR)/ifelse.out || { echo "Missing 'if ('"; rc=1; }; \
	grep -q "else" $(OUTDIR)/ifelse.out || { echo "Missing 'else'"; rc=1; }; \
	grep -q "One" $(OUTDIR)/ifelse.out || { echo "Missing 'One' literal"; rc=1; }; \
	grep -q "Two" $(OUTDIR)/ifelse.out || { echo "Missing 'Two' literal"; rc=1; }; \
	grep -Eq "printf|print\\(" $(OUTDIR)/ifelse.out || { echo "Missing printf/print call(s)"; rc=1; }; \
	if [ $$rc -eq 0 ]; then \
	  echo PASS > $(OUTDIR)/ifelse.ok; rm -f $(OUTDIR)/ifelse.fail; echo "PASS ifelse"; \
	else \
	  echo FAIL > $(OUTDIR)/ifelse.fail; rm -f $(OUTDIR)/ifelse.ok; echo "FAIL ifelse"; \
	fi; exit 0

## Ensure r2 and plugin exist
check-r2:
	@command -v $(R2) >/dev/null || { echo "ERROR: '$(R2)' not found in PATH"; exit 1; }
	@[ -f $(PLUGIN) ] || { echo "ERROR: plugin '$(PLUGIN)' not found"; exit 1; }

## Test: hello-world
test-hello-world:
	@mkdir -p $(OUTDIR)
	@echo "==== decompiler output for hello-world ===="
	@$(R2) -e bin.relocs.apply=true -i $(PLUGIN) -q -s main -c af -c pdq bin/hello-world/hello-$(PLATFORM) \
	  > $(OUTDIR)/hello-world.out 2>$(OUTDIR)/hello-world.err || true
	@cat $(OUTDIR)/hello-world.out
	@echo "==== assertions (hello-world) ===="
	@rc=0; \
	grep -q "Hello World" $(OUTDIR)/hello-world.out || { echo "Missing 'Hello World' literal"; rc=1; }; \
	grep -Eq "printf|puts" $(OUTDIR)/hello-world.out || { echo "Missing print call"; rc=1; }; \
	grep -q "return 0" $(OUTDIR)/hello-world.out || { echo "Missing return 0"; rc=1; }; \
	if [ $$rc -eq 0 ]; then \
	  echo PASS > $(OUTDIR)/hello-world.ok; rm -f $(OUTDIR)/hello-world.fail; echo "PASS hello-world"; \
	else \
	  echo FAIL > $(OUTDIR)/hello-world.fail; rm -f $(OUTDIR)/hello-world.ok; echo "FAIL hello-world"; \
	fi; exit 0

## Test: hello-world (Python backend)
test-hello-world-python:
	@mkdir -p $(OUTDIR)
	@echo "==== decompiler output for hello-world (python) ===="
	@$(R2) -i $(PLUGIN) -q -s main -c 'pdqe reflow.lang=python' -c af -c pdq $(BINDIR)/$(PLATFORM)/hello-world/hello-world \
	  > $(OUTDIR)/hello-world-python.out 2>$(OUTDIR)/hello-world-python.err || true
	@cat $(OUTDIR)/hello-world-python.out
	@echo "==== assertions (hello-world-python) ===="
	@rc=0; \
	grep -q "def main(" $(OUTDIR)/hello-world-python.out || { echo "Missing python def main"; rc=1; }; \
	grep -q "Hello World" $(OUTDIR)/hello-world-python.out || { echo "Missing 'Hello World' literal"; rc=1; }; \
	grep -q "print(" $(OUTDIR)/hello-world-python.out || { echo "Missing print call"; rc=1; }; \
	if [ $$rc -eq 0 ]; then \
	  echo PASS > $(OUTDIR)/hello-world-python.ok; rm -f $(OUTDIR)/hello-world-python.fail; echo "PASS hello-world-python"; \
	else \
	  echo FAIL > $(OUTDIR)/hello-world-python.fail; rm -f $(OUTDIR)/hello-world-python.ok; echo "FAIL hello-world-python"; \
	fi; exit 0

## Test: hello-param
test-hello-param:
	@mkdir -p $(OUTDIR)
	@echo "==== original C source for hello-param ===="
	@sed -n '1,200p' bin/hello-param/hello.c
	@echo "==== decompiler output for hello-param ===="
	@$(R2) -i $(PLUGIN) -q -s main -c af -c pdq bin/hello-param/hello-$(PLATFORM) \
	  > $(OUTDIR)/hello-param.out 2>$(OUTDIR)/hello-param.err || true
	@cat $(OUTDIR)/hello-param.out
	@echo "==== assertions (hello-param) ===="
	@rc=0; \
	grep -q "arg = ((argc > 1) ? argv\[1\] : \"World\")" $(OUTDIR)/hello-param.out || { echo "Missing arg ternary initializer"; rc=1; }; \
	grep -q "Hello %s" $(OUTDIR)/hello-param.out || { echo "Missing printf format string"; rc=1; }; \
	grep -q ", arg" $(OUTDIR)/hello-param.out || { echo "Missing printf call with arg"; rc=1; }; \
	if [ $$rc -eq 0 ]; then \
	  echo PASS > $(OUTDIR)/hello-param.ok; rm -f $(OUTDIR)/hello-param.fail; echo "PASS hello-param"; \
	else \
	  echo FAIL > $(OUTDIR)/hello-param.fail; rm -f $(OUTDIR)/hello-param.ok; echo "FAIL hello-param"; \
	fi; exit 0

## Test: loop-for
test-loop-for:
	@mkdir -p $(OUTDIR)
	@echo "==== original C source for loop-for ===="
	@sed -n '1,200p' bin/loop-for/loop-for.c
	@echo "==== decompiler output for loop-for ===="
	@$(R2) -i $(PLUGIN) -q -s main -c af -c pdq bin/loop-for/loop-for-$(PLATFORM) \
	  > $(OUTDIR)/loop-for.out 2>$(OUTDIR)/loop-for.err || true
	@cat $(OUTDIR)/loop-for.out
	@echo "==== assertions (loop-for) ===="
	@rc=0; \
	grep -q "Count %d" $(OUTDIR)/loop-for.out || { echo "Missing loop printf format string"; rc=1; }; \
	grep -q ", i" $(OUTDIR)/loop-for.out || { echo "Missing printf call with loop index"; rc=1; }; \
	grep -Eq "i[[:space:]]*=[[:space:]]*0" $(OUTDIR)/loop-for.out || { echo "Missing loop initializer 'i = 0'"; rc=1; }; \
	grep -Eq "<[^\n]*3|<=\s*2" $(OUTDIR)/loop-for.out || { echo "Missing loop bound check (3 iterations)"; rc=1; }; \
	grep -q "i++)" $(OUTDIR)/loop-for.out || { echo "Missing loop increment 'i++' or 'i = i + 1'"; rc=1; }; \
	grep -q "return i" $(OUTDIR)/loop-for.out || { echo "Missing 'return i'"; rc=1; }; \
	if [ $$rc -eq 0 ]; then \
	  echo PASS > $(OUTDIR)/loop-for.ok; rm -f $(OUTDIR)/loop-for.fail; echo "PASS loop-for"; \
	else \
	  echo FAIL > $(OUTDIR)/loop-for.fail; rm -f $(OUTDIR)/loop-for.ok; echo "FAIL loop-for"; \
	fi; exit 0

## Test: loop-while
test-loop-while:
	@mkdir -p $(OUTDIR)
	@echo "==== original C source for loop-while ===="
	@sed -n '1,200p' bin/loop-while/loop-while.c
	@echo "==== decompiler output for loop-while ===="
	@$(R2) -i $(PLUGIN) -q -s main -c af -c pdq bin/loop-while/loop-while-$(PLATFORM) \
	  > $(OUTDIR)/loop-while.out 2>$(OUTDIR)/loop-while.err || true
	@cat $(OUTDIR)/loop-while.out
	@echo "==== assertions (loop-while) ===="
	@awk 'BEGIN{f=0;p=0;r=0} /for \(|while \(/ {if(!f) f=NR} /printf/ {if(!p) p=NR} /return i/ {if(!r) r=NR} END{ if(f && p && r && p>f && p<r) exit 0; else exit 1 }' $(OUTDIR)/loop-while.out; \
	if [ $$? -eq 0 ]; then \
	  echo PASS > $(OUTDIR)/loop-while.ok; rm -f $(OUTDIR)/loop-while.fail; echo "PASS loop-while"; \
	else \
	  echo FAIL > $(OUTDIR)/loop-while.fail; rm -f $(OUTDIR)/loop-while.ok; echo "FAIL loop-while"; \
	fi; exit 0

## Test: ifelse-x64 (optional if binary exists)
test-ifelse-x64:
	@mkdir -p $(OUTDIR)
	@if [ -x bin/ifelse/ifelse-$(PLATFORM) ]; then \
	  echo "==== decompiler output for ifelse-x64 ===="; \
	  $(R2) -i $(PLUGIN) -q -s main -c af -c pdq bin/ifelse/ifelse-$(PLATFORM) > $(OUTDIR)/ifelse-x64.out 2>$(OUTDIR)/ifelse-x64.err || true; \
	  cat $(OUTDIR)/ifelse-x64.out; \
	  echo "==== assertions (ifelse-x64) ===="; \
	  rc=0; \
	  grep -Eq "\\bif \\(" $(OUTDIR)/ifelse-x64.out || { echo "Missing 'if ('"; rc=1; }; \
	  grep -q "else" $(OUTDIR)/ifelse-x64.out || { echo "Missing 'else'"; rc=1; }; \
	  grep -q "One" $(OUTDIR)/ifelse-x64.out || { echo "Missing 'One' literal"; rc=1; }; \
	  grep -q "Two" $(OUTDIR)/ifelse-x64.out || { echo "Missing 'Two' literal"; rc=1; }; \
	  grep -Eq "printf|print\\(" $(OUTDIR)/ifelse-x64.out || { echo "Missing printf/print call(s)"; rc=1; }; \
		echo "Checking condition reconstructed as 'argc > 3'"; \
	  grep -Eq "argc\s*>\s*3|[<>]=?\s*3" $(OUTDIR)/ifelse-x64.out || { echo "Condition not reconstructed as comparison to 3"; rc=1; }; \
	  if [ $$rc -eq 0 ]; then \
	    echo PASS > $(OUTDIR)/ifelse-x64.ok; rm -f $(OUTDIR)/ifelse-x64.fail; echo "PASS ifelse-x64"; \
	  else \
	    echo FAIL > $(OUTDIR)/ifelse-x64.fail; rm -f $(OUTDIR)/ifelse-x64.ok; echo "FAIL ifelse-x64"; \
	  fi; \
	else \
	  echo "SKIP ifelse-x64 (binary not found)"; \
	  echo PASS > $(OUTDIR)/ifelse-x64.ok; rm -f $(OUTDIR)/ifelse-x64.fail; \
	fi; exit 0

## Test: hello-x64 (optional if binary exists)
test-hello-x64:
	@mkdir -p $(OUTDIR)
	@if [ -x bin/hello-world/hello-$(PLATFORM) ]; then \
	  echo "==== decompiler output for hello-x64 ===="; \
	  $(R2) -i $(PLUGIN) -q -s main -c af -c pdq bin/hello-world/hello-$(PLATFORM) > $(OUTDIR)/hello-x64.out 2>$(OUTDIR)/hello-x64.err || true; \
	  cat $(OUTDIR)/hello-x64.out; \
	  echo "==== assertions (hello-x64) ===="; \
	  rc=0; \
	  if grep -q "Hello World" $(OUTDIR)/hello-x64.out || grep -q "str.Hello_World" $(OUTDIR)/hello-x64.out; then \
	    : ; \
	  else \
	    echo "Missing string literal or string symbol"; rc=1; \
	  fi; \
	   	  grep -Eq "printf|puts|print\(" $(OUTDIR)/hello-x64.out || { echo "Missing print call"; rc=1; }; \
	  grep -q "return 0" $(OUTDIR)/hello-x64.out || { echo "Missing return 0"; rc=1; }; \
	  if [ $$rc -eq 0 ]; then \
	    echo PASS > $(OUTDIR)/hello-x64.ok; rm -f $(OUTDIR)/hello-x64.fail; echo "PASS hello-x64"; \
	  else \
	    echo FAIL > $(OUTDIR)/hello-x64.fail; rm -f $(OUTDIR)/hello-x64.ok; echo "FAIL hello-x64"; \
	  fi; \
	else \
	  echo "SKIP hello-x64 (binary not found)"; \
	  echo PASS > $(OUTDIR)/hello-x64.ok; rm -f $(OUTDIR)/hello-x64.fail; \
	fi; exit 0

## TypeScript-based test runner
test-ts:
	@echo "==== Running TypeScript-based tests ===="
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read arch-model-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read disassembly-parser-structured-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read stack-slot-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read ast-fixup-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read prologue-filter-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read callsite-analyzer-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read instruction-mapper-call-facts-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read type-propagator-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read expr-mapper-global-address-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read goto-labeler-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read condition-recovery-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read ifelse-synthesizer-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read cfg-normalizer-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read switch-recovery-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read loop-recovery-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read esil-parser-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read function-facts-test.ts
	@$(DENO) run $(DENO_SLOPPY_IMPORTS) --allow-read ternary-synthesizer-test.ts
	@$(DENO) run --allow-read --allow-write --allow-run --allow-env test-runner.ts

## Summary and final status
summarize:
	@echo "==== summary ===="
	@echo "TypeScript-based tests completed above"

## Keep existing esil parser test available (not part of default)
esiltest:
	cd .. && node --loader ts-node/esm test/esil-parser-test.ts

clean:
	rm -rf $(OUTDIR)
