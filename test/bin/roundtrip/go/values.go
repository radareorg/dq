package main

//go:noinline
func factorial(n int64) int64 {
	if n <= 1 {
		return 1
	}
	return n * factorial(n-1)
}

//go:noinline
func total(n int64) int64 {
	var sum int64
	for i := int64(0); i < n; i++ {
		sum += i
	}
	return sum
}

//go:noinline
func classify(n int64) int64 {
	switch n {
	case -10:
		return 3
	case 0:
		return 7
	case 8:
		return 17
	default:
		return -1
	}
}
