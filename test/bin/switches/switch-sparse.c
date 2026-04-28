#include <stdio.h>

static volatile int guard;

__attribute__((noinline)) static int hit(const char *name, int value) {
	guard += value;
	puts(name);
	return value;
}

int main(int argc, char **argv) {
	int x = argc * 17;

	(void)argv;
	switch (x) {
	case 17:
		return hit("sparse-17", 17);
	case 119:
		return hit("sparse-119", 119);
	case 255:
		return hit("sparse-255", 255);
	case 1024:
		return hit("sparse-1024", 1024);
	default:
		return hit("sparse-default", -1);
	}
}
