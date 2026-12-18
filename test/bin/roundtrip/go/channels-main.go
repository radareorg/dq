package main

func main() {
	ch := make(chan int, 2)
	Send(ch, -8)
	println(Offer(ch, 0), Offer(ch, 3), Pending(ch), Room(ch), Receive(ch))
	Finish(ch)
	for i := 0; i < 2; i++ {
		n, ok := Poll(ch)
		println(n, ok)
	}
	println(Receive(ch), Offer(nil, 7), Pending(nil), Room(nil))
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
}
