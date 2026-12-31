


use orca_whirlpools_core::{swap_quote_by_output_token, TickArrays, TickArrayFacade, TickFacade,
    WhirlpoolFacade, WhirlpoolRewardInfoFacade};
use std::cell::RefCell;

type Key = [u8; 32];
const CAPACITY: usize = 96;
const TICK_SIZE: usize = 9988;
const POOL_DISC: [u8; 8] = [63, 149, 209, 12, 225, 128, 99, 9];
const TICK_DISC: [u8; 8] = [69, 97, 189, 190, 110, 7, 66, 187];

struct Pool { key: Key, mints: [Key; 2], vaults: [Key; 2], facade: WhirlpoolFacade }
struct Vault { key: Key, mint: Key, pool: Key, units: u64 }
enum Row {
    Pool(Pool),
    Mint { key: Key, decimals: u8 },
    Vault(Vault),
    Ticks { pool: Key, array: Box<TickArrayFacade> },
}

thread_local! {
    static INPUT: RefCell<[u8; 32 + TICK_SIZE]> = const {RefCell::new([0; 32 + TICK_SIZE])};
    static OUTPUT: RefCell<[u8; 40]> = const {RefCell::new([0; 40])};
    static ROWS: RefCell<[Option<Row>; CAPACITY]> = const {RefCell::new([const {None}; CAPACITY])};
}
#[no_mangle]
pub extern "C" fn input_offset() -> *mut u8 { INPUT.with(|v| v.borrow_mut().as_mut_ptr()) }
#[no_mangle]
pub extern "C" fn output_offset() -> *const u8 { OUTPUT.with(|v| v.borrow().as_ptr()) }
#[no_mangle]
pub extern "C" fn clear() { ROWS.with(|rows| rows.borrow_mut().fill_with(||None)); }

fn bytes<const N: usize>(b: &[u8], i: usize) -> [u8; N] {
    b[i..i + N].try_into().expect("validated layout width")
}
fn u128_at(b: &[u8], i: usize) -> u128 { u128::from_le_bytes(bytes(b,i)) }
fn u16_at(b: &[u8], i: usize) -> u16 { u16::from_le_bytes(bytes(b,i)) }

fn decode(key: Key, kind: u32, b: &[u8]) -> Option<Row> {
    match (kind, b.len()) {
        (0, 653) if b[..8] == POOL_DISC => {
            let facade = WhirlpoolFacade {
                tick_spacing: u16_at(b,41), fee_tier_index_seed: bytes(b,43),
                fee_rate: u16_at(b,45), protocol_fee_rate: u16_at(b,47),
                liquidity: u128_at(b,49), sqrt_price: u128_at(b,65),
                tick_current_index: i32::from_le_bytes(bytes(b,81)),
                fee_growth_global_a: u128_at(b,165), fee_growth_global_b: u128_at(b,245),
                reward_last_updated_timestamp: u64::from_le_bytes(bytes(b,261)),
                reward_infos: std::array::from_fn(|i| WhirlpoolRewardInfoFacade {
                    emissions_per_second_x64: u128_at(b,365+128*i), growth_global_x64: u128_at(b,381+128*i)
                })
            };
            if facade.tick_spacing == 0 || facade.is_initialized_with_adaptive_fee() || facade.liquidity == 0 ||
                facade.fee_rate > 10000 || facade.protocol_fee_rate > 2500 { return None; }
            Some(Row::Pool(Pool {key,mints:[bytes(b,101),bytes(b,181)],vaults:[bytes(b,133),bytes(b,213)],facade}))
        }
        (1,82) if b[45] == 1 => Some(Row::Mint {key,decimals:b[44]}),
        (2,165) if b[108] == 1 && bytes::<4>(b,72) == [0;4] && bytes::<4>(b,129) == [0;4] =>
            Some(Row::Vault(Vault {key,mint:bytes(b,0),pool:bytes(b,32),units:u64::from_le_bytes(bytes(b,64))})),
        (3,TICK_SIZE) if b[..8] == TICK_DISC => {
            if (0..88).any(|i| b[12+113*i] > 1) { return None; }
            let ticks = std::array::from_fn(|i| {
                let at = 12+113*i;
                TickFacade {initialized:b[at]!=0,liquidity_net:i128::from_le_bytes(bytes(b,at+1)),
                    liquidity_gross:u128_at(b,at+17),fee_growth_outside_a:u128_at(b,at+33),
                    fee_growth_outside_b:u128_at(b,at+49),
                    reward_growths_outside:std::array::from_fn(|j|u128_at(b,at+65+j*16))}
            });
            Some(Row::Ticks {pool:bytes(b,TICK_SIZE-32),
                array:Box::new(TickArrayFacade {start_tick_index:i32::from_le_bytes(bytes(b,8)),ticks})})
        }
        _ => None,
    }
}

#[no_mangle]
pub extern "C" fn install(slot: usize, kind: u32, len: usize) -> u32 {
    if slot >= CAPACITY || len > TICK_SIZE { return 0; }
    ROWS.with(|rows| INPUT.with(|input| {
        let b=input.borrow();
        let Some(row)=decode(bytes(&*b,0),kind,&b[32..32+len]) else { return 0 };
        rows.borrow_mut()[slot]=Some(row);
        1
    }))
}

#[no_mangle]
pub extern "C" fn exact_out(pool:usize, mint_a:usize, mint_b:usize, vault_a:usize, vault_b:usize,
    array0:usize, array1:usize, array2:usize, a_to_b:u32, decimals_a:u32, decimals_b:u32,
    output:u64, slippage:u32, timestamp:i64) -> u32 {
    if a_to_b > 1 || output == 0 || slippage > 30 || timestamp < 0 { return 0; }
    ROWS.with(|entries| {
        let rows=entries.borrow();
        let row=|s:usize| rows.get(s).and_then(Option::as_ref);
        let Some(Row::Pool(p))=row(pool) else { return 0 };
        for (i,(m,v,d)) in [(mint_a,vault_a,decimals_a),(mint_b,vault_b,decimals_b)].into_iter().enumerate() {
            let Some(Row::Mint {key,decimals})=row(m) else { return 0 };
            let Some(Row::Vault(holder))=row(v) else { return 0 };
            if u32::from(*decimals)!=d || *key!=p.mints[i] || holder.key!=p.vaults[i] ||
                holder.mint!=*key || holder.pool!=p.key || (i==a_to_b as usize && holder.units<output) { return 0; }
        }
        let spacing=i32::from(p.facade.tick_spacing);
        let width=88*spacing;
        let direction=if a_to_b==1 {-1} else {1};
        let Some(adjusted)=p.facade.tick_current_index.checked_add(if a_to_b==1 {0} else {spacing}) else { return 0 };
        let start=i64::from(adjusted).div_euclid(i64::from(width))*i64::from(width);
        let tick=|slot:usize,i:i64| match row(slot) {
            Some(Row::Ticks {pool,array}) if *pool==p.key &&
                i64::from(array.start_tick_index)==start+i*direction*i64::from(width) => Some(**array),
            _ => None,
        };
        let (Some(a),Some(b),Some(c))=(tick(array0,0),tick(array1,1),tick(array2,2)) else { return 0 };
        let Ok(q)=swap_quote_by_output_token(output,a_to_b==0,slippage as u16,p.facade,None,
            TickArrays::Three(a,b,c),timestamp as u64,None,None) else { return 0 };
        if q.token_out!=output || q.token_est_in==0 || q.token_max_in<q.token_est_in { return 0; }
        OUTPUT.with(|out|{
            let mut bytes=out.borrow_mut();
            for (chunk,n) in bytes[..32].chunks_exact_mut(8).zip([q.token_out,q.token_est_in,q.token_max_in,q.trade_fee]) {
                chunk.copy_from_slice(&n.to_le_bytes());
            }
            bytes[32..36].copy_from_slice(&q.trade_fee_rate_min.to_le_bytes());
            bytes[36..40].copy_from_slice(&q.trade_fee_rate_max.to_le_bytes());
        });
        40
    })
}
