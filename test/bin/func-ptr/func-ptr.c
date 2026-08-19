#include <stdio.h>
static int add(int a, int b) { return a + b; }
static int sub(int a, int b) { return a - b; }
static int mul(int a, int b) { return a * b; }
int main(int argc, char **argv) {
	int (*ops[3])(int, int) = { add, sub, mul };
	int (*op)(int, int) = ops[argc % 3];
	printf("op %d\n", op(argc, 7));
	return op(argc, 7);
}
