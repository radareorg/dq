PLUGDIR=$(shell r2pm -H R2PM_PLUGDIR)

all:
#	frida-compile -o plugin.r2.js src/main.ts
	r2pm -r r2frida-compile -o plugin.r2.js src/main.ts

old:
	r2pm -r r2frida-compile -o plugin.r2.js Attic/main.ts

clean:
	rm -f plugin.r2.js

fmt indent:
	deno fmt

test:
	$(MAKE) -C test

test-ls: user-uninstall
	$(MAKE) all
	r2 -i plugin.r2.js -qc pdq /bin/ls

user-install:
	mkdir -p "$(PLUGDIR)"
	cp -f plugin.r2.js "$(PLUGDIR)"

user-uninstall:
	rm -f "$(PLUGDIR)"/plugin.r2.js

.PHONY: test old all user-install user-uninstall fmt indent clean
