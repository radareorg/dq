PLATFORM := $(shell uname -s | tr '[:upper:]' '[:lower:]')-$(shell uname -m | sed 's/x86_64/x64/')
TARGET := objc-msgsend-$(PLATFORM)
CLANG ?= xcrun clang

all: $(TARGET)

$(TARGET): objc-msgsend.m
	$(CLANG) -O0 -fno-objc-arc -framework Foundation -o $@ $<

clean:
	rm -f $(TARGET)

.PHONY: all clean
