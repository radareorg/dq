package main

type pair struct{ A, B int64 }

func main() {
	for _, n := range []int64{-1 << 63, -1, 0, 41, 1<<63 - 1} {
		p := pairOf(n)
		println(p.A, p.B, delta(p))
	}
	println(echo("a\x00λ"))
	b := []byte{1, 2, 3, 4, 5}
	part, err := payload(b[1:3])
	println(len(part), cap(part), err == nil)
	wipe(part)
	wipe(nil)
	for _, x := range b {
		println(x)
	}
}
