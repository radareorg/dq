package main

//go:noinline
func window(a []byte, i, j int) []byte { return a[i:j] }

//go:noinline
func limit(a []byte, i, j, k int) []byte { return a[i:j:k] }

//go:noinline
func reserve(n, c int) []byte { return make([]byte, n, c) }

//go:noinline
func push(a []int, x int) []int { return append(a, x) }

//go:noinline
func Filter(values []int) []int {
	result := make([]int, 0, len(values))
	for _, v := range values {
		if v > 0 {
			result = append(result, v)
		}
	}
	return result
}

//go:noinline
func below(values []int) []int {
	result := make([]int, 0, len(values))
	for _, v := range values {
		if v < 7 {
			result = append(result, v)
		}
	}
	return result
}

//go:noinline
func nonzero(values []int) []int {
	result := make([]int, 0, len(values))
	for _, v := range values {
		if v != 0 {
			result = append(result, v)
		}
	}
	return result
}

//go:noinline
func negative(values []int) []int {
	result := make([]int, 0, len(values))
	for _, v := range values {
		if v < 0 {
			result = append(result, v)
		}
	}
	return result
}

//go:noinline
func push32(a []int32, x int32) []int32 { return append(a, x) }

//go:noinline
func push16(a []uint16, x uint16) []uint16 { return append(a, x) }
