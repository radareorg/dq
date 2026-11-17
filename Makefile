PLUGDIR=$(shell r2pm -H R2PM_PLUGDIR)

all:
#	frida-compile -o reflow.r2.js src/main.ts
	r2pm -r r2frida-compile -cS -o reflow.r2.js src/main.ts

debug:
	r2pm -r r2frida-compile -o reflow.r2.js src/main.ts

old:
	r2pm -r r2frida-compile -o reflow.r2.js Attic/main.ts

clean:
	rm -f reflow.r2.js

s slides:
	r2 -i doc/slides.r2.md --
ss:
	r2 -e scr.demo=true -i doc/slides.r2.md --

fmt indent:
	deno fmt $(FMT_FILES)

test:
	$(MAKE) -C test

test-ls: user-uninstall
	$(MAKE) all
	r2 -i reflow.r2.js -qc 'aaa;pdq' /bin/ls

user-install:
	mkdir -p "$(PLUGDIR)"
	cp -f reflow.r2.js "$(PLUGDIR)"

user-uninstall:
	rm -f "$(PLUGDIR)"/reflow.r2.js

.PHONY: test old all debug user-install user-uninstall fmt indent clean s slides
