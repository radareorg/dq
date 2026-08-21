# Reflow test suite.
#
#   make test                  run unit + integration tests
#   make unit                  unit tests only (test/*-test.ts)
#   make integration           integration tests only (test/bin/*/*.yaml)
#   make integration FILTER=x  run specs whose name contains x
#   make show FILTER=x         run matching specs and print decompiler output
#   make update                regenerate golden files from current output
#   make add NAME=my-test      scaffold a new test program + spec
#   make bins                  rebuild committed cross-arch binaries (needs zig)
#
# See README.md in this directory for the YAML spec format.

.PHONY: all test unit integration show update add bins check-r2 clean

DENO ?= deno
R2 ?= r2
PLUGIN ?= ../reflow.r2.js
# Keep in sync with R2V in .github/workflows/ci.yml.
# NOTE: 6.2.0 predates the switchop daddr/dsize JSON fields and the
# arm64 zero-extend ESIL; reflow tolerates both, but bump this once a
# release carries them (NEXT.todo H1).
CI_R2V := 6.2.0
FILTER ?=

all: test

test: check-r2 unit integration

unit:
	@$(DENO) run --allow-read --allow-run harness/unit.ts

integration: check-r2
	@$(DENO) run --allow-read --allow-write --allow-run --allow-env harness/run.ts $(FILTER)

show: check-r2
	@$(DENO) run --allow-read --allow-write --allow-run --allow-env harness/run.ts --show $(FILTER)

update: check-r2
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
	@v=$$($(R2) -qv 2>/dev/null); case "$$v" in \
	  $(CI_R2V)*) ;; \
	  *) echo "WARNING: local radare2 $$v differs from CI-pinned $(CI_R2V); output drift is possible" ;; \
	esac

clean:
	rm -rf .out .build
