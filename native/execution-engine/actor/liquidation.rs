

mod getter;
use std::collections::BTreeMap;

const MIN_TICK: i32 = -16383;
const MAX_TICK: i32 = 16383;
const WIDTH: i32 = 2048;
const SCALE: u128 = 10_000_000_000_000;
const Q48: u128 = 1 << 48;
const RATIOS: [u128; 14] = [
    2150859953785115391, 4637736467054931, 215354044936586, 46406254420777,
    21542110950596, 14677230989051, 12114962232319, 11006798913544,
    10491329235871, 10242718992470, 10120631893548, 10060135135051,
    10030022500000, 10015000000000,
];

fn tick_at_ratio(ratio: u128) -> Option<i32> {
    if !(6093..=13_002_088_162_051_014_298_412_982).contains(&ratio) { return None; }
    let negative = ratio < Q48;
    let mut factor = if negative { Q48 * SCALE / ratio } else { ratio.checked_mul(SCALE)? / Q48 };
    let mut tick = 0;
    for (i, boundary) in RATIOS.iter().enumerate() {
        if factor >= *boundary {
            tick |= 1 << (13 - i);
            if i < 13 { factor = factor.checked_mul(SCALE)? / boundary; }
        }
    }
    Some(if negative { !tick } else { tick })
}

fn threshold(rate: u128, bps: u16) -> Option<i32> {
    if rate == 0 || rate > 10u128.pow(24) || !(1..=1000).contains(&bps) { return None; }
    let ratio = rate.checked_mul(Q48)? / 10u128.pow(15);
    tick_at_ratio(ratio.checked_mul(u128::from(bps))? / 1000)
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
enum Account { State, Config, Branch, Tick, Bitmap }

impl Account {
    fn layout(self) -> (usize, [u8; 8]) {
        match self {
            Self::State => (127, [0xe4,0xc4,0x52,0xa5,0x62,0xd2,0xeb,0x98]),
            Self::Config => (219, [0x63,0x56,0x2b,0xd8,0xb8,0x66,0x77,0x4d]),
            Self::Branch => (47, [0x0e,0x3f,0x64,0x32,0x19,0x08,0x1d,0x05]),
            Self::Tick => (40, [0xb0,0x5e,0x43,0xf7,0x85,0xad,0x07,0x73]),
            Self::Bitmap => (267, [0x5b,0xe8,0x3c,0x1d,0x7c,0x67,0x31,0xfc]),
        }
    }
}

#[link(wasm_import_module = "vault")]
extern "C" {


    fn read_account(kind: u32, vault: u32, index: u32, dest: *mut u8, len: usize) -> i32;
}

struct Bank {
    id: u16,
    rows: BTreeMap<(Account, u32), Option<Vec<u8>>>,
}
impl Bank {
    fn get(&mut self, kind: Account, index: u32) -> Result<Option<&[u8]>, ()> {
        let entry = self.rows.entry((kind, index));
        let value = match entry {
            std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::btree_map::Entry::Vacant(e) => {
                let (width, disc) = kind.layout();
                let mut bytes = vec![0; width];
                let n = unsafe { read_account(kind as u32, self.id.into(), index, bytes.as_mut_ptr(), width) };
                if n == 0 { e.insert(None) } else {
                    if n != width as i32 || bytes[..8] != disc || bytes[8..10] != self.id.to_le_bytes() { return Err(()); }
                    if (kind == Account::Branch || kind == Account::Tick) && word(&bytes, 10) != index { return Err(()); }
                    if kind == Account::Bitmap && u32::from(bytes[10]) != index { return Err(()); }
                    e.insert(Some(bytes))
                }
            }
        };
        Ok(value.as_deref())
    }
}

fn word(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}

struct Layout {
    top: i32, selected: u32, bound: i32, next_tick: i32, init_branch: bool, init_tick: bool,
    branches: Vec<u32>, ticks: Vec<i32>, bitmaps: Vec<u32>,
}

fn layout(bank: &mut Bank, rate: u128, bound_override: Option<i32>) -> Result<Layout, ()> {
    let state = bank.get(Account::State, 0)?.ok_or(())?;
    let top = word(state, 11) as i32;
    let current = word(state, 15);
    let total = word(state, 19);
    if current == 0 || current > total || !(MIN_TICK..=MAX_TICK).contains(&top) { return Err(()); }
    let selected = match state[10] { 0 => current, 1 => total.checked_add(1).ok_or(())?, _ => return Err(()) };
    let config = bank.get(Account::Config, 0)?.ok_or(())?;
    if config[25] != 0 { return Err(()); }
    let configured = u16::from_le_bytes([config[16], config[17]]);
    let bound = match bound_override { Some(v) => v, None => threshold(rate, configured).ok_or(())? };
    if !(MIN_TICK..=MAX_TICK).contains(&bound) { return Err(()); }
    let init_branch = bank.get(Account::Branch, selected)?.is_none();
    let init_tick = bank.get(Account::Tick, top as u32)?.is_none();
    let mut branches = Vec::new();
    let mut branch = current;
    loop {
        if branches.len() == 64 || branches.contains(&branch) { return Err(()); }
        let row = bank.get(Account::Branch, branch)?.ok_or(())?;
        branches.push(branch);
        let next = word(row, 39);
        if branch == 0 && next == 0 { break; }
        branch = next;
    }
    let mut ticks = Vec::new();
    if top > bound && !init_tick { ticks.push(top); }
    let top_array = (top - MIN_TICK) / WIDTH;
    let mut next_tick = MIN_TICK;
    'arrays: for array in (0..=top_array).rev() {
        let Some(bitmap) = bank.get(Account::Bitmap, array as u32)? else { break };
        let first = MIN_TICK + array * WIDTH;
        for bit in (0..=(top - first - 1).min(WIDTH - 1)).rev() {
            if bitmap[11 + (bit / 8) as usize] & (1 << (bit % 8)) == 0 { continue; }
            let tick = first + bit;
            if tick <= bound || tick == MIN_TICK { next_tick = tick; break 'arrays; }
            if ticks.len() == 64 { return Err(()); }
            ticks.push(tick);
        }
    }
    for &tick in &ticks { bank.get(Account::Tick, tick as u32)?.ok_or(())?; }
    let mut bitmaps = Vec::new();
    for array in ((next_tick - MIN_TICK) / WIDTH..=top_array).rev() {
        if bank.get(Account::Bitmap, array as u32)?.is_some() { bitmaps.push(array as u32); }
    }
    Ok(Layout { top, selected, bound, next_tick, init_branch, init_tick, branches, ticks, bitmaps })
}



thread_local! { static OUTPUT: std::cell::RefCell<[u32; 160]> = const { std::cell::RefCell::new([0;160]) }; }

#[no_mangle]
pub extern "C" fn output_offset() -> *const u32 { OUTPUT.with(|o| o.borrow().as_ptr()) }

#[no_mangle]
pub extern "C" fn plan(vault: u32, rate_lo: u64, rate_hi: u64, has_override: u32, bound: i32) -> u32 {
    let Ok(id) = u16::try_from(vault) else { return 0 };
    if id == 0 || has_override > 1 { return 0; }
    let rate = (u128::from(rate_hi) << 64) | u128::from(rate_lo);
    let Ok(p) = layout(&mut Bank { id, rows: BTreeMap::new() }, rate, (has_override == 1).then_some(bound)) else { return 0 };
    OUTPUT.with(|o| {
        let mut out = o.borrow_mut();
        let header = [p.top as u32,p.selected,p.bound as u32,p.next_tick as u32,p.init_branch as u32,
            p.init_tick as u32,p.branches.len() as u32,p.ticks.len() as u32,p.bitmaps.len() as u32];
        out[..header.len()].copy_from_slice(&header);
        let mut n = header.len();
        for value in p.branches.into_iter().chain(p.ticks.into_iter().map(|t| t as u32)).chain(p.bitmaps) {
            out[n] = value; n += 1;
        }
        n as u32
    })
}

const FIXED_ROLES: [u8; 26] = [3,1,0,1,0,1,0,0,0,1,1,1,1,1,0,0,1,0,0,1,1,0,0,0,0,0];
thread_local! { static WIRE: std::cell::RefCell<[u8; 69]> = const { std::cell::RefCell::new([0;69]) }; }

#[no_mangle]
pub extern "C" fn wire_offset() -> *const u8 { WIRE.with(|w| w.borrow().as_ptr()) }

#[no_mangle]
pub extern "C" fn encode(principal: u64, floor_lo: u64, floor_hi: u64, groups: u32) -> u32 {
    let counts = groups.to_le_bytes();
    if principal == 0 || counts[0] == 0 || counts[1] == 0 || counts[1] > 64 || counts[2] > 64 || counts[3] > 16 { return 0; }
    WIRE.with(|w| {
        let mut out = w.borrow_mut();
        out[..8].copy_from_slice(&[0xdf,0xb3,0xe2,0x7d,0x30,0x2e,0x27,0x4a]);
        out[8..16].copy_from_slice(&principal.to_le_bytes());
        out[16..24].copy_from_slice(&floor_lo.to_le_bytes());
        out[24..32].copy_from_slice(&floor_hi.to_le_bytes());
        out[32..39].copy_from_slice(&[0,1,1,4,0,0,0]);
        out[39..43].copy_from_slice(&counts);
        out[43..].copy_from_slice(&FIXED_ROLES);
    });
    69
}



const KEYS: usize = 26;
const FIXED_ORDER: [usize; 26] = [

    0, 2, 1, 3, 4, 5, 8, 9, 6, 7,

    10, 11, 12, 13, 14, 15, 16, 17, 21, 18, 19, 20, 25, 22, 23, 24,
];
thread_local! {
    static KEYS_IN: std::cell::RefCell<[u8; KEYS * 32]> = const {std::cell::RefCell::new([0; KEYS * 32])};
    static METAS: std::cell::RefCell<[u8; 26 * 33]> = const {std::cell::RefCell::new([0; 26 * 33])};
}
#[no_mangle]
pub extern "C" fn keys_offset() -> *mut u8 { KEYS_IN.with(|k| k.borrow_mut().as_mut_ptr()) }
#[no_mangle]
pub extern "C" fn metas_offset() -> *const u8 { METAS.with(|k| k.borrow().as_ptr()) }
#[no_mangle]
pub extern "C" fn fixed_metas() -> u32 {
    KEYS_IN.with(|input| METAS.with(|out| {
        let keys = input.borrow();
        let mut metas = out.borrow_mut();
        for (i, slot) in FIXED_ORDER.iter().enumerate() {
            metas[i * 33..i * 33 + 32].copy_from_slice(&keys[slot * 32..(slot + 1) * 32]);
            metas[i * 33 + 32] = FIXED_ROLES[i];
        }
        26
    }))
}

#[no_mangle]
pub extern "C" fn initializer(vault: u32, kind: u32, index: u32) -> u32 {
    let Ok(id) = u16::try_from(vault) else { return 0 };
    if id == 0 { return 0; }
    let selector = match kind {
        0 if index > 0 => [0xa2,0x5b,0x39,0x17,0xe4,0x5d,0x6f,0x15],
        1 if (MIN_TICK..=MAX_TICK).contains(&(index as i32)) => [0x16,0x0d,0x3e,0x8d,0x49,0x59,0xb2,0x1d],
        _ => return 0,
    };
    WIRE.with(|w| {
        let mut bytes = w.borrow_mut();
        bytes[..8].copy_from_slice(&selector);
        bytes[8..10].copy_from_slice(&id.to_le_bytes());
        bytes[10..14].copy_from_slice(&index.to_le_bytes());
        bytes[14..18].copy_from_slice(&[3,0,1,0]);
        18
    })
}
