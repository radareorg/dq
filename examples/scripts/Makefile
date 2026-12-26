# The harness invokes pdq. with these exact scripts and checks the contracts.
DENO ?= deno
R2FRIDA_COMPILE ?= r2pm -r r2frida-compile
SCRIPTS = detect-termination recover-rotate call-report detect-zero-division match-call-argument call-summary
JAVASCRIPT = $(SCRIPTS:=.js)
API_SOURCES = $(wildcard ../../src/*.ts ../../src/*/*.ts)
.PHONY: all build check typecheck clean $(SCRIPTS)
all: $(SCRIPTS)

build: $(JAVASCRIPT)

%.js: %.ts tsconfig.json ../../tsconfig.json $(API_SOURCES)
	$(R2FRIDA_COMPILE) -B iife -S -T full -o $@ $<

check: build typecheck
	$(MAKE) -C ../../test integration FILTER=script-

typecheck:
	$(DENO) check $(SCRIPTS:=.ts)

$(SCRIPTS): build
	$(MAKE) -C ../../test show FILTER=script-$@

clean:
	rm -f $(JAVASCRIPT)
