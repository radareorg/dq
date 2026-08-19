#include <stdio.h>
union Val { int i; float f; char c[4]; };
int main(int argc, char **argv) {
	union Val v;
	v.i = argc * 100;
	printf("as int %d, first byte %d\n", v.i, v.c[0]);
	return v.c[0];
}
