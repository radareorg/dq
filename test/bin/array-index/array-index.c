#include <stdio.h>

int main(int argc, char **argv) {
	int a[8];
	int i;
	for (i = 0; i < 8; i++) {
		a[i] = i * argc;
	}
	printf("pick %d\n", a[argc & 7]);
	return a[0];
}
