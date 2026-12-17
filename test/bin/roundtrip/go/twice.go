package main

//go:noinline
func twice(value int64) int64 { return value + value }

func main() {
	println(twice(21))
}
