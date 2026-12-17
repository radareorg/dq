#include <stdio.h>

int main(int argc, char **argv) {
	const char *name = argc > 1 ? argv[1] : "guest";
	printf("%s: %d / %04x / %ld / 100%%\n", name, argc, (unsigned)argc * 17, (long)argc + 100);
	return argc;
}
