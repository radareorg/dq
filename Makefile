PLUGDIR=$(shell r2pm -H R2PM_PLUGDIR)
BUNDLE=r2dq.r2.js
CFABRIC?=../cfabric/cfabric
CFABRIC_TESTS=test/scripts/cfabric.ts test/delimited-text-test.ts
CFABRIC_DECLS=src/api/global.d.ts src/r2/RadareInterface.ts src/r2pipe.ts \
	src/semantics/RuntimeTypes.ts src/types/global.d.ts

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
	@set -e; for src in $(CFABRIC_DECLS); do \
		echo "Compiling $$src"; \
		"$(CFABRIC)" --emit-only "$$src"; \
	done
	mkdir -p test/.out/cfabric
	@set -e; for src in $(CFABRIC_TESTS); do \
		echo "Checking $$src"; \
		out=test/.out/cfabric/$${src##*/}; \
		deno run --check "$$src" > "$$out.deno"; \
		"$(CFABRIC)" "$$src" > "$$out.native"; \
		diff -u "$$out.deno" "$$out.native"; \
		CF_NO_OPT=1 "$(CFABRIC)" "$$src" > "$$out.no-opt"; \
		diff -u "$$out.deno" "$$out.no-opt"; \
	done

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
