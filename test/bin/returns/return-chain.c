#include <stdio.h>

__attribute__((noinline)) int add_one(int x) {
	return x + 1;
}

__attribute__((noinline)) int double_value(int x) {
	return x * 2;
}

int main(int argc, char **argv) {
	(void)argv;
	return double_value(add_one(argc));
}
