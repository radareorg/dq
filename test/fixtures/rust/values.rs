#[inline(never)]
#[unsafe(no_mangle)]
pub fn extent(s: &[u32]) -> usize {
    s.len()
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn empty(s: &str) -> bool {
    s.is_empty()
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn fallback(x: Option<i32>, y: i32) -> i32 {
    x.unwrap_or(y)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn answer(x: Result<i32, i32>) -> i32 {
    x.unwrap_or(-1)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn ready(x: Option<&i64>) -> bool {
    x.is_some()
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn bounded(x: u32, y: u32) -> u32 {
    x.saturating_add(y)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn below(x: u64, y: u64) -> u64 {
    x.saturating_sub(y)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn maybe(a: u32, b: u32) -> Option<u32> {
    a.checked_add(b)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn minus(a: u64, b: u64) -> Option<u64> {
    a.checked_sub(b)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn first(a: &[u8]) -> u8 {
    a.first().copied().unwrap_or(0)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn clamp(x: i32, y: i32) -> i32 {
    x.saturating_add(y)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn lower(x: i64, y: i64) -> i64 {
    x.saturating_sub(y)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn plus(a: i32, b: i32) -> Option<i32> {
    a.checked_add(b)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn is_ok(x: Result<u64, u64>) -> bool {
    x.is_ok()
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn present(x: Option<u32>) -> bool {
    x.is_some()
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn over(a: u32, b: u32) -> (u32, bool) {
    a.overflowing_add(b)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn down(a: i32, b: i32) -> (i32, bool) {
    a.overflowing_sub(b)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn times(a: u32, b: u32) -> Option<u32> {
    a.checked_mul(b)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn scale(a: i32, b: i32) -> Option<i32> {
    a.checked_mul(b)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn product(a: i64, b: i64) -> Option<i64> {
    a.checked_mul(b)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn area(a: u64, b: u64) -> Option<u64> {
    a.checked_mul(b)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn borrowed(x: Option<&i64>, fallback: i64) -> i64 {
    x.copied().unwrap_or(fallback)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn nonzero(n: u32) -> Option<core::num::NonZeroU32> {
    core::num::NonZeroU32::new(n)
}
#[inline(never)]
#[unsafe(no_mangle)]
pub fn valid(n: Option<core::num::NonZeroU32>) -> bool {
    n.is_some()
}

#[inline(never)]
#[unsafe(no_mangle)]
pub fn scaled(xs: &[u32], i: usize, k: u32) -> Option<u32> {
    xs.get(i)?.checked_mul(k)
}
fn main() {
    let xs = [0, u32::MAX, 7];
    assert_eq!(scaled(&[], 0, 0), None);
    assert_eq!(scaled(&xs, usize::MAX, 1), None);
    assert_eq!(scaled(&xs, 0, 8), Some(0));
    assert_eq!(scaled(&xs, 1, 2), None);
    assert_eq!(scaled(&xs, 2, 6), Some(42));
    assert_eq!(scaled(&xs, 3, 0), None);
    let make = std::hint::black_box(nonzero as fn(u32) -> Option<core::num::NonZeroU32>);
    for n in [0, 1, 23, u32::MAX] {
        let value = make(n);
        println!("{:?}", (value, valid(value)));
    }
    for x in [None, Some(&0), Some(&-5), Some(&i64::MAX)] {
        println!("{}", borrowed(x, 19));
    }
    let length = std::hint::black_box(extent as fn(&[u32]) -> usize);
    for (a, b) in [(0, 0), (0, 1), (12, 9), (u32::MAX, 1), (u32::MAX, u32::MAX)] {
        println!(
            "{:?}",
            (
                bounded(a, b),
                maybe(a, b),
                times(a, b),
                over(a, b),
                below(a.into(), b.into()),
                minus(a.into(), b.into())
            )
        );
    }
    for (a, b) in [
        (i32::MIN, -1),
        (i32::MAX, 1),
        (i32::MIN, 1),
        (i32::MAX, -1),
        (23, -6),
        (-1, 1),
    ] {
        println!("{:?}", (clamp(a, b), plus(a, b), down(a, b), scale(a, b)));
    }
    for (a, b) in [
        (i64::MIN, 1),
        (i64::MIN, -1),
        (i64::MAX, -1),
        (0, 0),
        (-13, -8),
    ] {
        println!(
            "{:?}",
            (lower(a, b), product(a, b), area(a as u64, b as u64))
        );
    }
    println!(
        "{:?}",
        (
            length(&[]),
            length(&[0, 1]),
            empty(""),
            empty("λ"),
            first(&[]),
            first(&[255, 0])
        )
    );
    println!(
        "{:?}",
        (
            fallback(None, 7),
            fallback(Some(-3), 7),
            answer(Ok(5)),
            answer(Err(5))
        )
    );
    println!(
        "{:?}",
        (
            ready(None),
            ready(Some(&0)),
            present(None),
            present(Some(0)),
            is_ok(Ok(0)),
            is_ok(Err(0))
        )
    );
}
