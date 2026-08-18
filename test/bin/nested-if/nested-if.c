#include <stdio.h>

int main(int argc, char **argv) {
	(void)argv;
	if (argc > 1) {
		if (argc > 3) {
			if (argc > 5) {
				puts("deep");
			} else {
				puts("mid");
			}
		} else {
			puts("low");
		}
	} else {
		puts("none");
	}
	return argc;
}
