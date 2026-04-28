#include <stdio.h>

static volatile int guard;

__attribute__((noinline)) static int mark(const char *name, int value) {
	guard += value;
	puts(name);
	return value;
}

int main(int argc, char **argv) {
	int ch = argc > 1 ? argv[1][0] : 'z';

	switch (ch) {
	case 'a':
		return mark("letter-a", 1);
	case 'b':
		return mark("letter-b", 2);
	case 'c':
		return mark("letter-c", 3);
	case 'd':
		return mark("letter-d", 4);
	case 'e':
		return mark("letter-e", 5);
	case 'f':
		return mark("letter-f", 6);
	case 'g':
		return mark("letter-g", 7);
	default:
		return mark("letter-default", 99);
	}
}
