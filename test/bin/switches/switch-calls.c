#include <stdio.h>

static volatile int guard;

__attribute__((noinline)) static int case0(int x) {
	guard += x;
	puts("case-zero");
	return 10;
}

__attribute__((noinline)) static int case1(int x) {
	guard += x;
	puts("case-one");
	return 11;
}

__attribute__((noinline)) static int case2(int x) {
	guard += x;
	puts("case-two");
	return 12;
}

__attribute__((noinline)) static int case3(int x) {
	guard += x;
	puts("case-three");
	return 13;
}

__attribute__((noinline)) static int case4(int x) {
	guard += x;
	puts("case-four");
	return 14;
}

__attribute__((noinline)) static int case5(int x) {
	guard += x;
	puts("case-five");
	return 15;
}

__attribute__((noinline)) static int case6(int x) {
	guard += x;
	puts("case-six");
	return 16;
}

__attribute__((noinline)) static int case_default(int x) {
	guard -= x;
	puts("case-default");
	return 99;
}

int main(int argc, char **argv) {
	int x = argc & 15;

	(void)argv;
	switch (x) {
	case 0:
		return case0(x);
	case 1:
		return case1(x);
	case 2:
		return case2(x);
	case 3:
		return case3(x);
	case 4:
		return case4(x);
	case 5:
		return case5(x);
	case 6:
		return case6(x);
	default:
		return case_default(x);
	}
}
