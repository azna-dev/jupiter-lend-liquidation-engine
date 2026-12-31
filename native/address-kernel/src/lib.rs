use curve25519_dalek::edwards::CompressedEdwardsY;
use sha2::{Digest, Sha256};
use std::cell::RefCell;



thread_local! {
    static BUFFER: RefCell<[u8; 512]> = const { RefCell::new([0; 512]) };
}

#[no_mangle]
pub extern "C" fn buffer_offset() -> *mut u8 {
    BUFFER.with(|buf| buf.borrow_mut().as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn find_bump(seed_bytes: usize) -> i32 {
    if seed_bytes > 480 {
        return -1;
    }
    BUFFER.with(|buf| {
        let mut bytes = buf.borrow_mut();
        let prefix = Sha256::new().chain_update(&bytes[32..32 + seed_bytes]);
        for bump in (1..=255u8).rev() {
            let address: [u8; 32] = prefix.clone().chain_update([bump])
                .chain_update(&bytes[..32]).chain_update(b"ProgramDerivedAddress")
                .finalize().into();


            let on_curve = CompressedEdwardsY(address).decompress()
                .is_some_and(|point| point.compress().to_bytes() == address);
            if !on_curve {
                bytes[..32].copy_from_slice(&address);
                return i32::from(bump);
            }
        }
        -1
    })
}
