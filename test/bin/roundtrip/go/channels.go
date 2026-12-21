package main

//go:noinline
func Send(ch chan<- int, n int) { ch <- n }

//go:noinline
func Receive(ch <-chan int) int { return <-ch }

//go:noinline
func Poll(ch <-chan int) (int, bool) { n, ok := <-ch; return n, ok }

//go:noinline
func Finish(ch chan<- int) { close(ch) }

//go:noinline
func Pending(ch <-chan int) int { return len(ch) }

//go:noinline
func Room(ch chan int) int { return cap(ch) }

//go:noinline
func Offer(ch chan<- int, n int) bool {
	select {
	case ch <- n:
		return true
	default:
		return false
	}
}

//go:noinline
func Lookup(m map[uint64]int, k uint64) (int, bool) { n, ok := m[k]; return n, ok }

//go:noinline
func Read(m map[uint64]int, k uint64) int { return m[k] }

//go:noinline
func Remove(m map[uint64]int, k uint64) { delete(m, k) }

//go:noinline
func Wipe(m map[uint64]int) { clear(m) }

//go:noinline
func Named(m map[string]int, s string) (int, bool) { n, ok := m[s]; return n, ok }

//go:noinline
func Erase(m map[string]int, s string) { delete(m, s) }

//go:noinline
func Member(m map[uint32]int, k uint32) int { return m[k] }

//go:noinline
func TryRead(ch <-chan int) (int, bool, bool) {
	select {
	case n, ok := <-ch:
		return n, ok, true
	default:
		return 0, false, false
	}
}

//go:noinline
func DrainOne(ch <-chan int) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

//go:noinline
func Bump(m map[string]int, s string) { m[s]++ }

//go:noinline
func Set(m map[string]int, s string, n int) { m[s] = n }
