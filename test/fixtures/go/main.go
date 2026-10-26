package main

//go:noinline
func add(a, b int) int { return a + b }

//go:noinline
func sum(n int) int {
	s := 0
	for i := 0; i < n; i++ {
		s += i
	}
	return s
}

//go:noinline
func choose(n int) int {
	switch n {
	case 0:
		return 11
	case 1:
		return 22
	case 2:
		return 33
	case 3:
		return 44
	case 4:
		return 55
	case 5:
		return 66
	case 6:
		return 77
	case 7:
		return 88
	default:
		return -1
	}
}

//go:noinline
func identity[T ~int | ~int64](v T) T { return v }

//go:noinline
func hello() { println("hello world") }

func main() {
	hello()
	println(add(3, 4), sum(10), choose(4), identity(42), identity(int64(43)))
	println(sparse(5), branch(-4), nested(10), factorial(5), forward(4))
}

//go:noinline
func sparse(n int) int {
	switch n {
	case -10:
		return 7
	case 5:
		return 13
	case 100:
		return 29
	default:
		return 0
	}
}

//go:noinline
func branch(n int) int {
	if n < 0 {
		return -n
	}
	return n + 3
}

//go:noinline
func nested(n int) int {
	s := 0
	for i := 0; i < n; i++ {
		if i&1 == 0 {
			s += i
		} else {
			s -= i
		}
	}
	return s
}

//go:noinline
func factorial(n int) int {
	if n <= 1 {
		return 1
	}
	return n * factorial(n-1)
}

//go:noinline
func forward(n int) int { return add(n, 9) }
