package main

//go:noinline
func window(a []byte, i, j int) []byte { return a[i:j] }

//go:noinline
func limit(a []byte, i, j, k int) []byte { return a[i:j:k] }

//go:noinline
func reserve(n, c int) []byte { return make([]byte, n, c) }

//go:noinline
func push(a []int, x int) []int { return append(a, x) }
