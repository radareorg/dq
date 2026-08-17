#include <stdio.h>

struct point {
	int x;
	int y;
};

__attribute__((noinline)) int manhattan(struct point *p) {
	return p->x + p->y;
}

int main(int argc, char **argv) {
	struct point p;
	p.x = argc;
	p.y = argc * 2;
	printf("dist %d\n", manhattan(&p));
	return 0;
}
