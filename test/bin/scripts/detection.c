__attribute__((noinline)) int divide_by_zero(int value) {
	/* Keep a real zero-divisor instruction: C's undefined division could vanish. */
#if defined(__aarch64__)
	int result;
	__asm__ volatile ("sdiv %w0, %w1, wzr" : "=r" (result) : "r" (value));
#elif defined(__x86_64__)
	long result;
	__asm__ volatile ("xorq %%rcx, %%rcx; cqto; idivq %%rcx"
		: "=a" (result) : "0" ((long)value) : "rcx", "rdx", "cc");
#else
#error Unsupported division fixture architecture
#endif
	return result;
}

__attribute__((noinline)) int X(int value, int tag) {
	return value + tag;
}

__attribute__((noinline)) int safe_divide(int value, int divisor) {
	return value / divisor;
}

__attribute__((noinline)) int no_match(void) {
	return X(2, 9);
}

int main(int argc, char **argv) {
	return X(argc, 7);
}
