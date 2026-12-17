#include <stdio.h>

__attribute__((noinline)) int square(int x) {
	return x * x;
}

__attribute__((noinline)) int increment(int x) {
	return x + 1;
}

__attribute__((noinline)) int combine(int x) {
	return square(x) + increment(x);
}

int main(int argc, char **argv) {
	printf("result %d\n", combine(argc));
	return 0;
}
