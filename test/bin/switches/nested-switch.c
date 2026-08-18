#include <stdio.h>

int main(int argc, char **argv) {
	int x = argc & 3;
	int y = argv[0][0] & 3;

	switch (x) {
	case 0:
		switch (y) {
		case 0:
			puts("inner-zero");
			break;
		case 1:
			puts("inner-one");
			break;
		default:
			puts("inner-rest");
			break;
		}
		break;
	case 1:
		puts("outer-one");
		break;
	default:
		puts("outer-rest");
		break;
	}
	return x + y;
}
