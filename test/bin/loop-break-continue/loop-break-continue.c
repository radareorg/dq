#include <stdio.h>

int main(int argc, char **argv) {
	int sum = 0;
	int i;

	(void)argv;
	for (i = 0; i < 100; i++) {
		if (i == argc) {
			continue;
		}
		if (sum > 40) {
			puts("early-out");
			break;
		}
		sum += i;
	}
	printf("sum %d\n", sum);
	return sum;
}
