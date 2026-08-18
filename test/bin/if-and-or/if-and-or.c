#include <stdio.h>

int main(int argc, char **argv) {
	int a = argc;
	int b = argv[0][0];

	if (a > 0 && b < 10) {
		puts("both");
	} else if (a < 0 || b == 0) {
		puts("either");
	} else {
		puts("neither");
	}
	return a + b;
}
