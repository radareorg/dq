# The harness invokes pdq. with these exact scripts and checks the contracts.
DENO ?= deno
.PHONY: all check typecheck detect-termination recover-rotate call-report
all: detect-termination recover-rotate call-report

check: typecheck
	$(MAKE) -C ../../test integration FILTER=script-

typecheck:
	$(DENO) check --check-js detect-termination.js recover-rotate.js call-report.js

detect-termination recover-rotate call-report:
	$(MAKE) -C ../../test show FILTER=script-$@
