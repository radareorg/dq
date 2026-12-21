# r2dq test suite.
#
#   make test                  run unit + integration tests
#   make unit                  unit tests only (test/*-test.ts)
#   make roundtrip             recompile and run recovered C, C++, Swift and Go
#   make roundtrip ROUNDTRIP=swift  run just the Swift roundtrips
#   make differential         compare recompiled output with the source on many inputs
#   make swift-objc-runtime    check synthetic Objective-C bridges (Darwin arm64)
#   make swift-metadata-runtime check stripped Swift metadata (Darwin arm64)
#   make swift-errors-runtime  check Swift error paths and cleanup (Darwin arm64)
#   make vala-runtime          compile/run recovered Vala (Darwin arm64 + valac)
#   make integration           integration tests only (test/bin/*/*.yaml)
#   make integration FILTER=x  run specs whose name contains x
#   make show FILTER=x         run matching specs and print decompiler output
#   make update                regenerate golden files from current output
#   make add NAME=my-test      scaffold a new test program + spec
#   make bins                  rebuild committed cross-arch binaries (needs zig)
#
# See README.md in this directory for the YAML spec format.

.PHONY: all test unit integration script-build script-types vala-runtime rust-runtime go-runtime bpf-runtime loop-state-runtime division-runtime integer-runtime address-runtime firmware-runtime inline-runtime attributes-runtime show update add bins check-r2 clean

DENO ?= deno
R2 ?= r2
SWIFTC ?= swiftc
GO ?= go
ROUNDTRIP ?=
DIFFERENTIAL ?=
PLUGIN ?= ../r2dq.r2.js
# CI tracks radare2 master; keep the local minimum in sync with its environment.
R2_MIN_VERSION ?= 6.2.7
FILTER ?=

all: test

test: check-r2 unit integration script-types roundtrip differential loop-state-runtime division-runtime integer-runtime address-runtime firmware-runtime inline-runtime attributes-runtime

.PHONY: roundtrip
roundtrip: check-r2
	@R2="$(R2)" CC="$(CC)" CXX="$(CXX)" SWIFTC="$(SWIFTC)" GO="$(GO)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-roundtrip.ts $(ROUNDTRIP)

attributes-runtime: check-r2
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-analysis-export.ts
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-function-attributes.ts

inline-runtime: check-r2
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-inline.ts

firmware-runtime: check-r2
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-xtensa-loops.ts
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-xtensa-stack.ts
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-xtensa.ts
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-v850-entry.ts
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-global-pointers.ts
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-firmware.ts

address-runtime: check-r2
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-address-semantics.ts

.PHONY: differential
differential: check-r2
	@R2="$(R2)" CC="$(CC)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-differential.ts $(DIFFERENTIAL)

integer-runtime: check-r2
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-integer-semantics.ts

division-runtime: check-r2
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-division.ts

loop-state-runtime: check-r2
	@R2="$(R2)" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-loop-state.ts

script-types:
	$(MAKE) -C ../examples/scripts typecheck

script-build:
	$(MAKE) -C ../examples/scripts build

unit: script-build
	@$(DENO) run --allow-read --allow-run harness/unit.ts

integration: check-r2 script-build
	@$(DENO) run --allow-read --allow-write --allow-run --allow-env harness/run.ts $(FILTER)

.PHONY: java-runtime kotlin-runtime jvm-runtime
jvm-runtime: java-runtime kotlin-runtime

kotlin-runtime: check-r2
	@R2="$(R2)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-write --allow-run --allow-env harness/run.ts kotlin-data-class-equals kotlin-try-finally
	@$(DENO) run --allow-read --allow-write --allow-run scripts/check-jvm.ts kotlin

java-runtime: check-r2
	@R2="$(R2)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-write --allow-run --allow-env harness/run.ts java-try-finally
	@$(DENO) run --allow-read --allow-write --allow-run scripts/check-jvm.ts java

.PHONY: swift-objc-runtime swift-metadata-runtime swift-errors-runtime
swift-errors-runtime: check-r2
	@R2="$(R2)" SWIFTC="$(SWIFTC)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-swift-errors.ts

swift-metadata-runtime: check-r2
	@R2="$(R2)" SWIFTC="$(SWIFTC)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-swift-metadata.ts

swift-objc-runtime: check-r2
	@R2="$(R2)" SWIFTC="$(SWIFTC)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-swift-objc.ts

vala-runtime: check-r2
	@R2="$(R2)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-vala.ts

rust-runtime: check-r2
	@R2="$(R2)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-rust.ts

go-runtime: check-r2
	@R2="$(R2)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-go.ts
	@R2="$(R2)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-go-aggregates.ts

bpf-runtime: check-r2
	@R2="$(R2)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-bpf.ts

show: check-r2 script-build
	@$(DENO) run --allow-read --allow-write --allow-run --allow-env harness/run.ts --show $(FILTER)

update: check-r2 script-build
	@$(DENO) run --allow-read --allow-write --allow-run --allow-env harness/run.ts --update $(FILTER)

add:
	@test -n "$(NAME)" || { echo "usage: make add NAME=my-test"; exit 1; }
	@$(DENO) run --allow-read --allow-write harness/add.ts $(NAME)

## Rebuild the committed cross-arch binaries (requires zig) and the native
## Objective-C fixture when running on Darwin.
bins:
	$(MAKE) -C bin/hello-world
	$(MAKE) -C bin/hello-param
	$(MAKE) -C bin/ifelse
	$(MAKE) -C bin/loop-for
	$(MAKE) -C bin/loop-while
ifeq ($(shell uname -s),Darwin)
	$(MAKE) -C bin/objc-msgsend
endif

check-r2:
	@command -v $(R2) >/dev/null || { echo "ERROR: '$(R2)' not found in PATH"; exit 1; }
	@[ -f $(PLUGIN) ] || { echo "ERROR: plugin '$(PLUGIN)' not found (run 'make' in the repo root)"; exit 1; }
	@v=$$($(R2) -qv 2>/dev/null); \
	  awk -v actual="$$v" -v required="$(R2_MIN_VERSION)" 'BEGIN { \
	    if (actual !~ /^[0-9]+\.[0-9]+\.[0-9]+/) exit 1; \
	    split(actual, a, /[.-]/); split(required, b, /[.-]/); \
	    for (i = 1; i <= 3; i++) { \
	      if (a[i] + 0 > b[i] + 0) exit 0; \
	      if (a[i] + 0 < b[i] + 0) exit 1; \
	    } \
	  }' || { echo "ERROR: radare2 $$v is below $(R2_MIN_VERSION); current radare2 git is required for the metadata tests"; exit 1; }

clean:
	rm -rf .out .build

.PHONY: managed-runtime csharp-runtime dart-runtime javascript-runtime
managed-runtime: csharp-runtime dart-runtime javascript-runtime

csharp-runtime dart-runtime javascript-runtime:
	@$(DENO) run --allow-read --allow-write --allow-run --allow-env scripts/check-managed.ts $(@:-runtime=)

.PHONY: hermes-runtime
hermes-runtime: check-r2
	@R2="$(R2)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-env --allow-run scripts/check-hermes.ts

.PHONY: csharp-binary dart-binary il2cpp-binary flutter-binary
csharp-binary dart-binary il2cpp-binary flutter-binary: check-r2
	@R2="$(R2)" PLUGIN="$(abspath $(PLUGIN))" $(DENO) run --allow-read --allow-env --allow-run --allow-write scripts/check-managed-binaries.ts $(@:-binary=)
