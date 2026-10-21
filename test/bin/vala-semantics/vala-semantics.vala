namespace ValaSamples {
    [CCode (cname = "sample_equal")]
    public static bool equal (string? left, string? right) {
        return left == right;
    }
    [CCode (cname = "sample_not_equal")]
    public static bool not_equal (string? left, string? right) {
        return left != right;
    }
    public class Counter : GLib.Object {
        public int current;
        [CCode (cname = "sample_counter_add")]
        public int add (int value) { return current + value; }
        [CCode (cname = "sample_counter_matches")]
        public bool matches (string? text, bool enabled) { return enabled && text == "ready"; }
        [CCode (cname = "sample_static_peek")]
        public static int peek (Counter counter, int value) { return counter.current + value; }
    }
    [CCode (cname = "sample_use_counter")]
    public static int use_counter (Counter? counter, int value) {
        if (counter == null) return -1;
        return counter.add (value);
    }
    [CCode (cname = "sample_check_counter")]
    public static bool check_counter (Counter? counter, string? text, bool enabled) {
        if (counter == null) return false;
        return counter.matches (text, enabled);
    }
}
