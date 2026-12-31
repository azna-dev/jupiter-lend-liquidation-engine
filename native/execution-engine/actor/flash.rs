

use std::cell::RefCell;

const PROFILES: &[u8; 7 * 14 * 32] = include_bytes!("flash-profiles.bin");
const ROLES: [u8;14] = [3,1,1,0,1,1,0,1,0,0,0,0,0,0];
const BORROW: [u8;8] = [0x67,0x13,0x4e,0x18,0xf0,0x09,0x87,0x3f];
const PAYBACK: [u8;8] = [0xd5,0x2f,0x99,0x89,0x54,0xf3,0x5e,0xe8];
const ADMIN: [u8;8] = [0xa2,0xa1,0x2d,0x1c,0x83,0x5b,0xca,0x58];
const ACCOUNT_COUNT: usize = 14;
thread_local! { static BUFFER: RefCell<[u8; 768]> = const { RefCell::new([0;768]) }; }

#[no_mangle]
pub extern "C" fn buffer_offset() -> *mut u8 { BUFFER.with(|b| b.borrow_mut().as_mut_ptr()) }




fn build(market:u32,buf:&mut [u8;768])->Option<()> {
    let index=match market {1|11|25|40=>0,3|27=>1,51|53=>2,37|39=>3,6=>4,28=>5,57=>6,_=>return None};
    let profile=&PROFILES[index*448..(index+1)*448];
    let admin=&buf[128..221];
    let amount=u64::from_le_bytes(buf[221..229].try_into().ok()?);
    if amount==0 || buf[64..96]!=profile[96..128] || buf[96..128]!=profile[320..352]
        || buf[0..32]==buf[32..64] || buf[0..32]==[0;32] || buf[32..64]==[0;32]
        || admin[..8]!=ADMIN || admin[40..72]!=profile[288..320] || admin[72]!=1
        || admin[83]!=0 || admin[84..92]!=[0;8] {return None;}
    let bps=u16::from_le_bytes(admin[73..75].try_into().ok()?);
    let fee=u64::try_from((u128::from(amount)*u128::from(bps)).div_ceil(10000)).ok()?;
    amount.checked_add(fee)?;
    let payer:[u8;32]=buf[..32].try_into().ok()?;
    let ata:[u8;32]=buf[32..64].try_into().ok()?;


    buf[..8].copy_from_slice(&fee.to_le_bytes());
    for (offset,disc) in [(8,BORROW),(24,PAYBACK)] {
        buf[offset..offset+8].copy_from_slice(&disc);
        buf[offset+8..offset+16].copy_from_slice(&amount.to_le_bytes());
    }
    for i in 0..ACCOUNT_COUNT {
        let at=40+i*33;
        let key=match i {0=>&payer[..],2=>&ata[..],_=>&profile[i*32..(i+1)*32]};
        buf[at..at+32].copy_from_slice(key);buf[at+32]=ROLES[i];
    }
    Some(())
}

#[no_mangle]
pub extern "C" fn build_flash(market:u32)->u32 {
    BUFFER.with(|b| if build(market,&mut b.borrow_mut()).is_some(){502}else{0})
}
