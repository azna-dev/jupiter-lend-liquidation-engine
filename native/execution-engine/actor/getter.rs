

use super::{tick_at_ratio, Account, MAX_TICK, MIN_TICK, Q48};
use std::cell::RefCell;

const ORACLE_WIDTH: usize = 279;
const MAX_SOURCES: usize = 4;
const SOURCE_WIDTH: usize = 66;
const ORACLE_DISC: [u8; 8] = [139, 194, 131, 179, 140, 179, 229, 244];
const LIQUIDATE_RATE: [u8; 8] = [228, 169, 73, 39, 91, 82, 27, 5];
const EXCHANGE_PRICES: [u8; 8] = [237, 128, 83, 152, 52, 21, 231, 86];





thread_local! {
    static INPUT: RefCell<[u8; 640]> = const { RefCell::new([0;640]) };
    static RESULT: RefCell<[u8; 320]> = const { RefCell::new([0;320]) };
}

#[no_mangle]
pub extern "C" fn getter_input() -> *mut u8 { INPUT.with(|b| b.borrow_mut().as_mut_ptr()) }
#[no_mangle]
pub extern "C" fn getter_output() -> *const u8 { RESULT.with(|b| b.borrow().as_ptr()) }

#[no_mangle]
pub extern "C" fn getter_instructions(count: u32) -> u32 {
    let n = count as usize;
    if !(1..=MAX_SOURCES).contains(&n) { return 0; }
    INPUT.with(|input| RESULT.with(|out| {
        let b = input.borrow();
        if b[..8] != ORACLE_DISC || b[10..14] != count.to_le_bytes() { return 0; }
        let mut result = out.borrow_mut();
        let fixed = ORACLE_WIDTH + MAX_SOURCES * 33;
        result[..32].copy_from_slice(&b[fixed..fixed + 32]);
        let mut pos = 32;
        for i in 0..n {
            let row = 14 + SOURCE_WIDTH * i;
            let expected = ORACLE_WIDTH + 33 * i;
            let kind=b[571+i];
            if !matches!(kind,1|4) || b[row + 65] != kind || b[row + 32] > 1 ||
                b[row..row + 33] != b[expected..expected + 33] { return 0; }
            result[pos..pos + 32].copy_from_slice(&b[row..row + 32]);
            pos += 32;
        }
        result[pos..pos + 8].copy_from_slice(&LIQUIDATE_RATE);
        result[pos + 8..pos + 10].copy_from_slice(&b[8..10]);
        pos += 10;
        result[pos..pos + 128].copy_from_slice(&b[fixed + 32..fixed + 160]);
        result[pos + 128..pos + 136].copy_from_slice(&EXCHANGE_PRICES);
        (pos + 136) as u32
    }))
}

fn valuation(b: &[u8], id: u16) -> Option<[i32; 3]> {
    let rate = u128::from_le_bytes(b[..16].try_into().ok()?);
    let supply = u128::from_le_bytes(b[48..64].try_into().ok()?);
    let borrow = u128::from_le_bytes(b[64..80].try_into().ok()?);
    let state = &b[80..207];
    let config = &b[207..426];
    if rate == 0 || rate > 10u128.pow(24) || supply == 0 || borrow == 0 ||
        state[..8] != Account::State.layout().1 || config[..8] != Account::Config.layout().1 ||
        state[8..10] != id.to_le_bytes() || config[8..10] != id.to_le_bytes() ||
        config[26..58] != b[426..458] || config[154..218] != b[458..522] { return None; }
    let top = i32::from_le_bytes(state[11..15].try_into().ok()?);
    let lower = u16::from_le_bytes(config[16..18].try_into().ok()?);
    let upper = u16::from_le_bytes(config[18..20].try_into().ok()?);
    if !(MIN_TICK..=MAX_TICK).contains(&top) || lower == 0 || upper < lower || upper > 1000 { return None; }
    let adjusted = (rate.checked_mul(supply)? / borrow).min(10u128.pow(26));


    let unit = 10u128.pow(15);
    let ratio = (adjusted / unit).checked_mul(Q48)?
        .checked_add((adjusted % unit).checked_mul(Q48)? / unit)?;
    let band = |factor: u16| tick_at_ratio(ratio.checked_mul(factor.into())? / 1000);
    Some([top, band(lower)?, band(upper)?])
}

#[no_mangle]
pub extern "C" fn getter_band(vault: u32) -> u32 {
    let Ok(id) = u16::try_from(vault) else { return 0 };
    if id == 0 { return 0; }
    INPUT.with(|input| RESULT.with(|out| {
        let Some(ticks) = valuation(&*input.borrow(), id) else { return 0 };
        for (word, tick) in out.borrow_mut()[..12].chunks_exact_mut(4).zip(ticks) {
            word.copy_from_slice(&tick.to_le_bytes());
        }
        12
    }))
}
