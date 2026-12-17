package main

func main() {
	for n := int64(-12); n <= 15; n++ {
		println(n, factorial(n), total(n), classify(n))
	}
}
