#include <stdio.h>
int main(int argc, char **argv) {
	unsigned int u = (unsigned int)(argc - 5);
	int s = argc - 5;
	if (u > 100) puts("u big");
	if (s < 0) puts("s negative");
	return (int)(u >> 1) + (s >> 1);
}
