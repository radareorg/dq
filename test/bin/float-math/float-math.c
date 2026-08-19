#include <stdio.h>
int main(int argc, char **argv) {
	double x = (double)argc;
	double y = x * 1.5 + 2.0;
	double z = y / 3.0;
	printf("result %f\n", z);
	return (int)z;
}
