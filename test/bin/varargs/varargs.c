#include <stdio.h>
#include <stdarg.h>
static int sum(int count, ...) {
	va_list ap; int i, s = 0;
	va_start(ap, count);
	for (i = 0; i < count; i++) s += va_arg(ap, int);
	va_end(ap);
	return s;
}
int main(int argc, char **argv) {
	printf("sum %d\n", sum(3, argc, argc * 2, argc * 3));
	return 0;
}
