package main

func nilWrite() {
	defer func() {
		if recover() == nil {
			panic("missing nil map panic")
		}
	}()
	Set(nil, "", 3)
}

func main() {
	nilWrite()
	counts := make(map[string]int)
	for _, s := range []string{"", "a\x00b", "a\x00b", ""} {
		Bump(counts, s)
	}
	Set(counts, "", -7)
	println(counts[""], counts["a\x00b"], len(counts))
	ch := make(chan int, 2)
	Send(ch, -8)
	println(Offer(ch, 0), Offer(ch, 3), Pending(ch), Room(ch), Receive(ch))
	Finish(ch)
	for i := 0; i < 2; i++ {
		n, ok := Poll(ch)
		println(n, ok)
	}
	println(Receive(ch), Offer(nil, 7), Pending(nil), Room(nil))
	stream := make(chan int, 3)
	stream <- 0
	stream <- -3
	stream <- 11
	for _, input := range []<-chan int{nil, stream, stream, stream, ch} {
		n, ok, selected := TryRead(input)
		println(n, ok, selected, DrainOne(input), len(input))
	}
	m := map[uint64]int{2: 0, 1 << 63: -6, 100: 12}
	for _, k := range []uint64{2, 1 << 63, 3} {
		n, ok := Lookup(m, k)
		println(n, ok, Read(m, k))
		Remove(m, k)
		n, ok = Lookup(m, k)
		println(n, ok, len(m))
	}
	Wipe(m)
	println(len(m))
	Remove(nil, 1)
	Wipe(nil)
	n, ok := Lookup(nil, 1)
	println(n, ok)
	names := map[string]int{"": 0, "a": -1, "a\x00λ": 3}
	for _, s := range []string{"a\x00λ", "a", "", "missing"} {
		n, ok := Named(names, s)
		Erase(names, s)
		_, exists := Named(names, s)
		println(n, ok, exists, len(names))
	}
	ids := map[uint32]int{1: 8, 1<<31 | 1: -9}
	println(Member(ids, 1), Member(ids, 1<<31|1), Member(nil, 2))
}
