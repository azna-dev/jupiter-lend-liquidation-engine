

const ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
static mut INPUT: [u8; 44] = [0; 44];
static mut OUTPUT: [u8; 44] = [0; 44];

#[no_mangle]
pub extern "C" fn input() -> *mut u8 { std::ptr::addr_of_mut!(INPUT).cast() }
#[no_mangle]
pub extern "C" fn output() -> *mut u8 { std::ptr::addr_of_mut!(OUTPUT).cast() }

#[no_mangle]
pub extern "C" fn to_text() -> usize {
    let bytes = unsafe { std::slice::from_raw_parts(input(), 32) };
    let out = unsafe { std::slice::from_raw_parts_mut(output(), 44) };
    let zeros = bytes.iter().take_while(|x| **x == 0).count();
    let mut digits = [0u8; 44];
    let mut n = 0;
    for &byte in &bytes[zeros..] {
        let mut carry = u32::from(byte);
        for d in &mut digits[..n] {
            carry += u32::from(*d) * 256;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry != 0 {
            digits[n] = (carry % 58) as u8;
            n += 1;
            carry /= 58;
        }
    }
    out[..zeros].fill(b'1');
    for (i, &digit) in digits[..n].iter().rev().enumerate() {
        out[zeros + i] = ALPHABET[usize::from(digit)];
    }
    zeros + n
}

const fn digit_table() -> [u8; 128] {
    let mut table = [255u8; 128];
    let mut i = 0;
    while i < ALPHABET.len() {
        table[ALPHABET[i] as usize] = i as u8;
        i += 1;
    }
    table
}
const DIGITS: [u8; 128] = digit_table();

#[no_mangle]
pub extern "C" fn from_text(len: usize) -> bool {
    if !(32..=44).contains(&len) { return false; }
    let text = unsafe { std::slice::from_raw_parts(input(), len) };
    let zeros = text.iter().take_while(|x| **x == b'1').count();
    let mut bytes = [0u8; 32];
    let mut n = 0;
    for c in &text[zeros..] {
        let digit = DIGITS.get(usize::from(*c)).copied().unwrap_or(255);
        if digit == 255 { return false; }
        let mut carry = u16::from(digit);
        for byte in &mut bytes[..n] {
            carry += u16::from(*byte) * 58;
            *byte = carry as u8;
            carry >>= 8;
        }
        if carry != 0 {
            if n == bytes.len() { return false; }
            bytes[n] = carry as u8;
            n += 1;
        }
    }
    if zeros + n != 32 { return false; }
    let out = unsafe { std::slice::from_raw_parts_mut(output(), 32) };
    out[..zeros].fill(0);
    for (i, &byte) in bytes[..n].iter().rev().enumerate() { out[zeros+i] = byte; }
    true
}
