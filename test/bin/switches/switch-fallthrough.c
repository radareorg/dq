#include <stdio.h>

int main(int argc, char **argv) {
	int x = argc & 7;
	int acc = 0;

	(void)argv;
	switch (x) {
	case 0:
		acc += 1;
		/* fallthrough */
	case 1:
		acc += 2;
		break;
	case 2:
		puts("fall-two");
		break;
	default:
		puts("fall-default");
		acc = -1;
		break;
	}
	printf("acc %d\n", acc);
	return acc;
}
