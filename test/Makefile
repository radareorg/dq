# esiltest
all: r2tests

r2tests:
#	r2 -q -s main -c af -c pdc bin/hello
	r2 -i ../plugin.r2.js -q -s main -c af -c pdq bin/hello-world/hello

esiltest:
	cd .. && node --loader ts-node/esm test/esil-parser-test.ts
