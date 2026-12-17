package main

//go:noinline
func pairOf(n int64) pair { return pair{n, n + 2} }

//go:noinline
func delta(p pair) int64 { return p.A - p.B }

//go:noinline
func payload(b []byte) ([]byte, error) { return b, nil }

//go:noinline
func echo(s string) string { return s }

//go:noinline
func wipe(b []byte) { clear(b) }
