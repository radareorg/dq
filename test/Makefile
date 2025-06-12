all: r2tests esiltest

r2tests:
	r2 -q -s main -c af -c pdc bin/hello
	r2 -i ../plugin.r2.js -q -s main -c af -c pdq bin/hello

esiltest:
	cd .. && npx ts-node test/esil-parser-test.ts
