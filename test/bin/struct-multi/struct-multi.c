#include <stdio.h>
struct Point { int x; int y; int z; };
int main(int argc, char **argv) {
	struct Point p;
	p.x = argc;
	p.y = argc * 2;
	p.z = p.x + p.y;
	printf("sum %d\n", p.x + p.y + p.z);
	return p.z;
}
