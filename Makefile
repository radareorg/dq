PLUGDIR=$(shell r2pm -H R2PM_PLUGDIR)
BUNDLE=r2dq.r2.js
CFABRIC?=../cfabric/cfabric

all:
#	frida-compile -o $(BUNDLE) src/main.ts
	r2pm -r r2frida-compile -cS -o $(BUNDLE) src/main.ts

debug:
	r2pm -r r2frida-compile -o $(BUNDLE) src/main.ts

old:
	r2pm -r r2frida-compile -o $(BUNDLE) Attic/main.ts

clean:
	rm -f $(BUNDLE)

s slides:
	r2 -i doc/slides.r2.md --
ss:
	r2 -e scr.demo=true -i doc/slides.r2.md --

fmt indent:
	deno fmt $(FMT_FILES)

test:
	$(MAKE) -C test

test-cfabric:
	mkdir -p test/.out/cfabric
	deno run --check test/scripts/cfabric.ts > test/.out/cfabric/deno
	$(CFABRIC) test/scripts/cfabric.ts > test/.out/cfabric/native
	diff -u test/.out/cfabric/deno test/.out/cfabric/native
	CF_NO_OPT=1 $(CFABRIC) test/scripts/cfabric.ts > test/.out/cfabric/no-opt
	diff -u test/.out/cfabric/deno test/.out/cfabric/no-opt

test-ls: user-uninstall
	$(MAKE) all
	r2 -i $(BUNDLE) -qc 'aaa;pdq' /bin/ls

user-install:
	mkdir -p "$(PLUGDIR)"
	cp -f $(BUNDLE) "$(PLUGDIR)"
	rm -f "$(PLUGDIR)/reflow.r2.js"

user-uninstall:
	rm -f "$(PLUGDIR)/$(BUNDLE)" "$(PLUGDIR)/reflow.r2.js"

.PHONY: test test-cfabric old all debug user-install user-uninstall fmt indent clean s slides
