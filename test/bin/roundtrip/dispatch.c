#include <stdio.h>

int main(int argc, char **argv) {
	switch (argc & 7) {
	case 0: puts("zero"); return 40;
	case 1: puts("one"); puts("again"); return 21;
	case 2: puts("two"); return 32;
	case 3: puts("three"); return 53;
	case 4: puts("four"); return 14;
	case 5: puts("five"); return 65;
	default: puts("other"); return 99;
	}
}
