#include <stdio.h>

__attribute__((noinline)) int fib(int n) {
	if (n < 2) {
		return n;
	}
	return fib(n - 1) + fib(n - 2);
}

int main(int argc, char **argv) {
	printf("fib %d\n", fib(argc));
	return 0;
}
