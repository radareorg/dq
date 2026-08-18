#include <stdio.h>

int main(int argc, char **argv) {
	int x = argc & 7;

	(void)argv;
	if (x == 0) {
		puts("arm-zero");
	} else if (x == 1) {
		puts("arm-one");
	} else if (x == 2) {
		puts("arm-two");
	} else if (x == 3) {
		puts("arm-three");
	} else {
		puts("arm-rest");
	}
	return x;
}
