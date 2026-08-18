#include <stdio.h>

int main(int argc, char **argv) {
	int x = argc & 3;
	int n = argv[0][0];
	int i;

	switch (x) {
	case 0:
		if (n > 0) {
			puts("body-pos");
		} else {
			puts("body-neg");
		}
		break;
	case 1:
		for (i = 0; i < n; i++) {
			puts("body-loop");
		}
		break;
	default:
		puts("body-default");
		break;
	}
	return x;
}
