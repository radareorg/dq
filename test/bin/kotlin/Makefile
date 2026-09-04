# Regenerate the committed DEX fixtures from their Kotlin sources.
# Not run by the test suite: the committed .dex files are analyzed as-is.
#
#   make -C test/bin/kotlin dex
#
STUDIO ?= /Applications/Android Studio.app/Contents
KOTLINC ?= $(STUDIO)/plugins/Kotlin/kotlinc/bin/kotlinc
SDK ?= $(HOME)/Library/Android/sdk
ANDROID_JAR ?= $(SDK)/platforms/android-34/android.jar
D8 ?= $(SDK)/build-tools/36.0.0/d8
export JAVA_HOME ?= $(STUDIO)/jbr/Contents/Home

dex: sample.dex more.dex

sample.dex: Sample.kt
	$(call dex,Sample.kt,$@)

more.dex: More.kt
	$(call dex,More.kt,$@)

define dex
	rm -rf .build && mkdir -p .build/classes .build/dex
	"$(KOTLINC)" -cp "$(ANDROID_JAR)" -d .build/classes $(1)
	"$(D8)" --lib "$(ANDROID_JAR)" --output .build/dex $$(find .build/classes -name '*.class')
	cp .build/dex/classes.dex $(2)
	rm -rf .build
endef

.PHONY: dex
