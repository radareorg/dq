package main

func probe(i, j, k int, full bool) {
	defer func() {
		if recover() != nil {
			println("panic")
		}
	}()
	a := reserve(2, 4)
	var b []byte
	if full {
		b = limit(a, i, j, k)
	} else {
		b = window(a, i, j)
	}
	if len(b) > 0 {
		b[0] = 42
	}
	println(len(b), cap(b), a[:4][0], a[:4][1], a[:4][2], a[:4][3])
}

func main() {
	println(push16(nil, 65535)[0], push32(nil, -2147483648)[0])
	a32 := make([]int32, 0, 1)
	push32(a32, -7)
	println(a32[:1][0])
	for _, a := range [][]int{nil, {}, {-1, 0}, {1, -2, 3, 0, 1 << 62, -1 << 62}} {
		for _, filter := range []func([]int) []int{Filter, below, nonzero, negative} {
			b := filter(a)
			println(b == nil, len(b), cap(b))
			for _, x := range b {
				println(x)
			}
			if len(b) > 0 {
				b[0] = 42
				println(a[0])
			}
		}

		for i := -1; i < 6; i++ {
			for j := -1; j < 6; j++ {
				probe(i, j, 0, false)
				for k := -1; k < 6; k++ {
					probe(i, j, k, true)
				}
			}
		}
		println(window(nil, 0, 0) == nil, limit(nil, 0, 0, 0) == nil, reserve(0, 0) == nil)
	}
	for _, a := range [][]int{nil, make([]int, 0, 1), {42}} {
		b := push(a, -9)
		println(len(b), b[len(b)-1])
		if a != nil {
			b[0] = 7
			println(a[:1][0])
		}
	}
}
