public delegate int Transform (int value);

[CCode (has_target = false)]
public delegate int PlainTransform (int value);

public static int apply_delegate (Transform transform, int value) {
    return transform (value) + 1;
}

public static int apply_plain_delegate (PlainTransform transform, int value) {
    return transform (value) + 1;
}
