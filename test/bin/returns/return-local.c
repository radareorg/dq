#include <stdio.h>

__attribute__((noinline)) int add_one(int x) {
	return x + 1;
}

int main(int argc, char **argv) {
	(void)argv;
	int value = add_one(argc);
	return value + 7;
}
