# esiltest
all:
	$(MAKE) hello_world
#	$(MAKE) hello_param
#	$(MAKE) loop_for

loop_for:
	@echo "==== decompiler output for hello-world ===="
	r2 -i ../plugin.r2.js -q -s main -c af -c pdq bin/loop-for/loop-for
	@echo ""

hello_world:
#	r2 -q -s main -c af -c pdc bin/hello
	@echo "==== decompiler output for hello-world ===="
	r2 -i ../plugin.r2.js -q -s main -c af -c pdq bin/hello-world/hello
	@echo ""

hello_param:
	@echo "==== original C source for hello-param ===="
	@sed -n '1,200p' bin/hello-param/hello.c
	@echo ""
	@echo "==== decompiler output for hello-param ===="
	@r2 -i ../plugin.r2.js -q -s main -c af -c pdq bin/hello-param/hello > /tmp/hello_param.out || true
	@cat /tmp/hello_param.out
	@echo "==== assertions ===="
	@grep -q "arg = ((argc > 1) ? argv\[1\] : \"World\")" /tmp/hello_param.out || (echo "Missing arg ternary initializer" && exit 1)
	@grep -q "Hello %s" /tmp/hello_param.out || (echo "Missing printf format string" && exit 1)
	@grep -q ", arg" /tmp/hello_param.out || (echo "Missing printf call with arg" && exit 1)

esiltest:
	cd .. && node --loader ts-node/esm test/esil-parser-test.ts
