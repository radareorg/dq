#include <stdio.h>

int main(int argc, char **argv) {
	int i = 0;
	do {
		printf("tick %d\n", i);
		i++;
	} while (i < argc);
	return i;
}
