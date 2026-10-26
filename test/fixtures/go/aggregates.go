package main

type pair struct{ A, B int64 }
type single struct{ N int64 }
type parseFailure struct{ Input, Message string }

func (e parseFailure) Error() string { return e.Message }

type nilFailure struct{}

func (*nilFailure) Error() string { return "typed nil" }

//go:noinline
func checked(n int64) (pair, error) {
	if n < 0 {
		return pair{}, parseFailure{"input", "negative input"}
	}
	return pair{n, n + 1}, nil
}

//go:noinline
func consume(n int64) int64 {
	p, err := checked(n)
	if err != nil {
		return -7
	}
	return p.A + p.B
}

//go:noinline
func forwardPair(n int64) (pair, error) { return checked(n) }

//go:noinline
func passBytes(b []byte) ([]byte, error) { return b, nil }

//go:noinline
func passString(s string) string { return s }

//go:noinline
func makePair(n int64) pair { return pair{n, n + 2} }

//go:noinline
func consumePair(p pair) int64 { return p.A - p.B }

//go:noinline
func makeSingle(n int64) single { return single{n} }

//go:noinline
func consumeSingle(p single) int64 { return p.N + 3 }

//go:noinline
func typedNil() (int64, error) { return 7, (*nilFailure)(nil) }

//go:noinline
func typedNilCheck() bool { _, err := typedNil(); return err != nil }

//go:noinline
func previousResults(n, start int64) int64 {
	var previous pair
	var total int64
	for i := start; i < n; i++ {
		next, err := checked(i)
		if err != nil {
			return -99
		}
		total += previous.A
		previous = next
	}
	return total
}

func main() {
	for n := int64(-5); n <= 6; n++ {
		p, err := forwardPair(n)
		if err != nil {
			e, ok := err.(parseFailure)
			if !ok || e.Input != "input" || e.Message != "negative input" {
				panic("error payload")
			}
			println(e.Error())
		}
		println(consume(n), p.A, p.B, err != nil, consumePair(makePair(n)))
	}
	b := make([]byte, 2, 7)
	out, err := passBytes(b)
	println(len(out), cap(out), err != nil, passString("a\x00λ"), typedNilCheck())
	println(previousResults(8, 0), previousResults(8, -1), previousResults(0, 0))
	println(consumeSingle(makeSingle(-8)), consumeSingle(makeSingle(11)))
}
