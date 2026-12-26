PLUGDIR=$(shell r2pm -H R2PM_PLUGDIR)
BUNDLE=dq.r2.js
CFABRIC?=../cfabric/cfabric
CFABRIC_INCLUDE?=$(dir $(CFABRIC))include
CFABRIC_BUILD=build/cfabric
# Ask the radare2 we link against for its native module extension. Fall back to
# the host name when r2 is not installed, so a clean checkout can still parse.
SO_EXT?=$(or $(shell r2 -H R2_LIBEXT 2>/dev/null),$(if $(filter Darwin,$(shell uname -s)),dylib,so))
CFABRIC_PLUGIN=$(CFABRIC_BUILD)/libdq.$(SO_EXT)
CFABRIC_NATIVE=$(CFABRIC_BUILD)/native/$(notdir $(CFABRIC_PLUGIN))
CFABRIC_ENGINE?=$(if $(filter Darwin,$(shell uname -s)),jsc,qjs)
# CFabric's ELF runtime uses PC-relative references to its own definitions.
# Bind them within the shared object so the linker can resolve them locally.
ifeq ($(shell uname -s),Linux)
CFABRIC_SHARED_FLAGS=-Wl,-Bsymbolic
endif
ifeq ($(CFABRIC_ENGINE),jsc)
CFABRIC_BUNDLE_FLAGS=-B iife
CFABRIC_CFLAGS=-DR2DQ_JSC
CFABRIC_LIBS=-Wl,-framework,JavaScriptCore
endif
R2?=r2
FILE?=-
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
	rm -f $(CFABRIC_BUILD)/engine.r2.js $(CFABRIC_BUILD)/info.r2.js $(CFABRIC_BUILD)/check.js $(CFABRIC_BUILD)/engine.inc \
		$(CFABRIC_BUILD)/bridge.o $(CFABRIC_PLUGIN) $(CFABRIC_BUILD)/native/bridge.o $(CFABRIC_NATIVE)

s slides:
	r2 -i doc/slides.r2.md --
ss:
	r2 -e scr.demo=true -i doc/slides.r2.md --

fmt indent:
	deno fmt $(FMT_FILES)

test:
	$(MAKE) -C test

.PHONY: test-version
test-version: all
	deno run --check --allow-read --allow-run --allow-env test/scripts/check-version.ts

.PHONY: test-contracts
test-contracts:
	deno run --check --allow-read --allow-run test/scripts/check-contracts.ts

.PHONY: test-verify-ls
test-verify-ls: all
	deno run --check --allow-read --allow-write=build --allow-run test/scripts/verify-ls.ts "$(R2)" "$(BUNDLE)"

.PHONY: test-contract-plugins
test-contract-plugins: all
	R2DQ_RADIUS2="$${R2DQ_RADIUS2:-$$(command -v radius2)}" deno run --check --allow-read --allow-write --allow-run test/scripts/check-contract-plugins.ts "$(R2)" "$(BUNDLE)" "$(CONTRACT_PLUGIN)"

test-roundtrip: all
	$(MAKE) -C test roundtrip

# The shared library registers pdq and embeds only the engine entry point.
cfabric:
	mkdir -p $(CFABRIC_BUILD)
	r2pm -r r2frida-compile $(CFABRIC_BUNDLE_FLAGS) -cS -o $(CFABRIC_BUILD)/engine.r2.js src/cfabric-engine.ts
	(cat $(CFABRIC_BUILD)/engine.r2.js && printf '\0') | xxd -i > $(CFABRIC_BUILD)/engine.inc
	$(CC) $(CFLAGS) $(CFABRIC_CFLAGS) -fPIC -I$(CFABRIC_BUILD) -I"$(CFABRIC_INCLUDE)" $$(pkg-config --cflags r_core) \
		-c cfabric/bridge.c -o $(CFABRIC_BUILD)/bridge.o
	"$(CFABRIC)" -shared $(CFABRIC_SHARED_FLAGS) -o $(CFABRIC_PLUGIN) $(CFABRIC_BUILD)/bridge.o \
		$$(pkg-config --libs r_core r_lang) $(CFABRIC_LIBS) -lm cfabric/plugin.ts

# Separate output so testing the AOT subset never overwrites the full plugin.
cfabric-native:
	mkdir -p $(CFABRIC_BUILD)/native
	$(CC) $(CFLAGS) -DR2DQ_NATIVE -fPIC -I"$(CFABRIC_INCLUDE)" $$(pkg-config --cflags r_core) \
		-c cfabric/bridge.c -o $(CFABRIC_BUILD)/native/bridge.o
	"$(CFABRIC)" -shared $(CFABRIC_SHARED_FLAGS) -o $(CFABRIC_NATIVE) $(CFABRIC_BUILD)/native/bridge.o \
		$$(pkg-config --libs-only-L r_core) -lr_core -lr_anal -lr_arch -lr_cons -lr_util -lm cfabric/native.ts

test-cfabric-native: cfabric-native test-cfabric-aot
	deno run --check --allow-run test/scripts/cfabric-native.ts "$(R2)" "$(abspath $(CFABRIC_NATIVE))"

run-cfabric: cfabric
	$(R2) -c "L $(abspath $(CFABRIC_PLUGIN))" "$(FILE)"

test-cfabric-plugin: cfabric all
	r2pm -r r2frida-compile -B iife -cS -o $(CFABRIC_BUILD)/check.js src/bench/check-native-analysis.ts
	deno run --check --allow-run test/scripts/cfabric-plugin.ts "$(R2)" "$(abspath $(CFABRIC_PLUGIN))" "$(BUNDLE)" "$(CFABRIC_ENGINE)" "$(abspath $(CFABRIC_BUILD)/check.js)"

bench-cfabric-plugin: cfabric all
	r2pm -r r2frida-compile -cS -o $(CFABRIC_BUILD)/info.r2.js src/bench/cfabric-info.ts
	deno run --check --allow-run test/scripts/bench-cfabric-plugin.ts "$(R2)" "$(abspath $(CFABRIC_PLUGIN))" "$(abspath $(BUNDLE))" "$(abspath $(CFABRIC_BUILD)/info.r2.js)" "$(BENCH_FILE)" "$(BENCH_CMD)" "$(abspath $(BENCH_BASE))"

user-install-cfabric: cfabric
	mkdir -p "$(PLUGDIR)"
	cp -f "$(CFABRIC_PLUGIN)" "$(PLUGDIR)/"

user-uninstall-cfabric:
	@test -n "$(PLUGDIR)"
	rm -f "$(PLUGDIR)/$(notdir $(CFABRIC_PLUGIN))"

# The address predicates must remain directly linkable from C.
test-cfabric-aot: test-cfabric-fold
	mkdir -p test/.out/cfabric
	"$(CFABRIC)" -c -o test/.out/cfabric/range.o test/scripts/cfabric-range.ts
	nm -u test/.out/cfabric/range.o > test/.out/cfabric/range.imports
	@test ! -s test/.out/cfabric/range.imports || { cat test/.out/cfabric/range.imports; exit 1; }
	$(CC) test/.out/cfabric/range.o -o test/.out/cfabric/range
	test/.out/cfabric/range

CFABRIC_PARITY_TESTS=test-cfabric-fold test-cfabric-ir test-cfabric-esil \
	test-cfabric-operations test-cfabric-ast test-cfabric-swift test-cfabric-defs \
	test-cfabric-memory test-cfabric-storage test-cfabric-dce test-cfabric-switch
test-cfabric-swift: CFABRIC_PARITY_SOURCE=test/swift-demangler-test.ts
test-cfabric-defs: CFABRIC_PARITY_SOURCE=test/reaching-defs-test.ts
test-cfabric-memory: CFABRIC_PARITY_SOURCE=test/memory-lifting-test.ts
test-cfabric-storage: CFABRIC_PARITY_SOURCE=test/storage-test.ts
test-cfabric-dce: CFABRIC_PARITY_SOURCE=test/dead-code-elim-test.ts
test-cfabric-switch: CFABRIC_PARITY_SOURCE=test/switch-recovery-test.ts
test-cfabric-tables: CFABRIC_PARITY_SOURCE=test/readonly-table-test.ts
test-cfabric-parity: $(CFABRIC_PARITY_TESTS)
$(CFABRIC_PARITY_TESTS) test-cfabric-tables:
	mkdir -p test/.out/cfabric
	@set -e; name=$(patsubst test-cfabric-%,%,$@); out=test/.out/cfabric/$$name; \
		src="$(or $(CFABRIC_PARITY_SOURCE),test/scripts/cfabric-$$name.ts)"; \
		deno run --check "$$src" > "$$out.deno"; \
		for mode in normal no-opt; do \
			if test "$$mode" = no-opt; then export CF_NO_OPT=1; else unset CF_NO_OPT; fi; \
			"$(CFABRIC)" --exe -o "$$out" "$$src"; \
			"$$out" > "$$out.native"; \
			diff -u "$$out.deno" "$$out.native"; \
		done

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

.PHONY: test test-version test-roundtrip test-cfabric test-cfabric-aot old all debug user-install user-uninstall fmt indent clean s slides
.PHONY: cfabric run-cfabric test-cfabric-plugin bench-cfabric-plugin user-install-cfabric user-uninstall-cfabric
.PHONY: cfabric-native test-cfabric-native test-cfabric-parity $(CFABRIC_PARITY_TESTS) test-cfabric-tables
