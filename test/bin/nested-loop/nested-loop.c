#include <stdio.h>

int main(int argc, char **argv) {
	int i, j;
	for (i = 0; i < argc; i++) {
		for (j = 0; j < 4; j++) {
			printf("cell %d %d\n", i, j);
		}
	}
	return i;
}
