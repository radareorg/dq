PLUGDIR=$(shell r2pm -H R2PM_PLUGDIR)
BUNDLE=r2dq.r2.js

all:
#	frida-compile -o $(BUNDLE) src/main.ts
	r2pm -r r2frida-compile -cS -o $(BUNDLE) src/main.ts

debug:
	r2pm -r r2frida-compile -o $(BUNDLE) src/main.ts

old:
	r2pm -r r2frida-compile -o $(BUNDLE) Attic/main.ts

clean:
	rm -f $(BUNDLE)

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
	r2 -i $(BUNDLE) -qc 'aaa;pdq' /bin/ls

user-install:
	mkdir -p "$(PLUGDIR)"
	cp -f $(BUNDLE) "$(PLUGDIR)"
	rm -f "$(PLUGDIR)/reflow.r2.js"

user-uninstall:
	rm -f "$(PLUGDIR)/$(BUNDLE)" "$(PLUGDIR)/reflow.r2.js"

.PHONY: test old all debug user-install user-uninstall fmt indent clean s slides
