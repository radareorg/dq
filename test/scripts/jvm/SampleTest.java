package com.example.sample;

class SampleTest {
    public static void main(String[] args) {
        Counter counter = new Counter(4);
        assert counter.inc() == 5;
        assert counter.getCount() == 5;
        counter.setCount(-1);
        assert counter.inc() == 0;
        assert SampleKt.countTo(-1) == 0;
        assert SampleKt.countTo(6) == 9;
        assert SampleKt.maybeLength(null) == -1;
        assert SampleKt.maybeLength("abc") == 3;
        assert SampleKt.sum(new int[]{}) == 0;
        assert SampleKt.sum(new int[]{-1, 4, 5}) == 8;
        assert SampleKt.describe(-1).equals("negative");
        assert SampleKt.describe(0).equals("zero");
        assert SampleKt.describe(9).equals("small");
        assert SampleKt.describe(10).equals("big");
        assert SampleKt.greet(null).equals("Hello, world!");
        assert SampleKt.greet("Ada").equals("Hello, Ada!");
        assert SampleKt.shout("hey").equals("HEY!");
    }
}
