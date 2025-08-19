# esiltest
all:
#	$(MAKE) hello_world
	$(MAKE) hello_param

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
	r2 -i ../plugin.r2.js -q -s main -c af -c pdq bin/hello-param/hello

esiltest:
	cd .. && node --loader ts-node/esm test/esil-parser-test.ts
