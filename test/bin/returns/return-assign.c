#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
	(void)argv;
	const char *volatile s = argc > 1 ? "foobar" : "foo";
	int foo = (int)strlen(s);
	printf("%d\n", foo);
	return foo;
}
