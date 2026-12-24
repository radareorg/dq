package com.example.more;

class WidgetTest {
    public static void main(String[] args) {
        assert Arithmetic.plus(5, -2) == 3;
        assert new Arithmetic().twice(-7) == -14;
        Widget w = new Widget();
        String[] expected = {"zero", "one", "few", "few", "many"};
        for (int i = 0; i < expected.length; i++) {
            assert w.digit(i).equals(expected[i]);
        }
        assert w.digit(9).equals("many");
        assert w.digit(10).equals("other");
        assert w.digit(-1).equals("other");
    }
}
