//! Sample 4: error path.
//!
//! Returns a custom error code (42) instead of 0. Solana treats any non-zero
//! return as a program failure, so this is the quickest way to test that the
//! client side surfaces `InstructionError::Custom(42)` and that the failed
//! transaction does not commit account changes.

#![no_std]

extern "C" {
    fn sol_log_(msg: *const u8, len: u64);
}

const ERR_CUSTOM: u64 = 42;

#[no_mangle]
pub unsafe extern "C" fn entrypoint(_input: *mut u8) -> u64 {
    let msg = b"failing on purpose";
    sol_log_(msg.as_ptr(), msg.len() as u64);
    ERR_CUSTOM
}
