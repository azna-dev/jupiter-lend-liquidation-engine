

use std::collections::{HashMap, HashSet};
#[cfg(not(target_arch = "wasm32"))]
use std::io::{self, Read, Write};
mod mirror;
mod projection;
mod market_plan;

type Result<T> = std::result::Result<T, &'static str>;
type Key = [u8; 32];
const MAX_FRAME: usize = 4*1024*1024;
const MAX_MESSAGE: usize = 4096 - 64;
const LIQ: &[u8] = &[0xdf,0xb3,0xe2,0x7d,0x30,0x2e,0x27,0x4a];
const BORROW: &[u8] = &[0x67,0x13,0x4e,0x18,0xf0,0x09,0x87,0x3f];
const REPAY: &[u8] = &[0xd5,0x2f,0x99,0x89,0x54,0xf3,0x5e,0xe8];
const SWAP: &[u8] = &[0x2b,0x04,0xed,0x0b,0x1a,0xc9,0x1e,0x62];
const TWO_HOP: &[u8] = &[186,143,209,29,254,2,194,117];


const WHIRLPOOL: &[u8] = &[14,3,104,95,142,144,144,83,228,88,18,28,102,245,167,106,237,199,112,106,161,28,130,248,170,149,42,143,43,120,121,169];
const JUPSOL_SOL: &[u8] = &[191,128,71,86,91,206,147,233,40,113,46,43,227,69,71,223,11,117,143,68,68,139,17,162,89,44,149,52,191,150,234,79];
const SOL_USDC: &[u8] = &[178,54,144,215,208,117,141,29,93,139,137,80,206,199,169,180,215,199,154,232,255,181,198,186,13,189,98,161,152,55,147,91];

struct Cursor<'a>(&'a [u8]);
impl<'a> Cursor<'a> {
    fn bytes(&mut self, n: usize) -> Result<&'a [u8]> {
        let (head, tail) = self.0.split_at_checked(n).ok_or("truncated frame")?;
        self.0 = tail;
        Ok(head)
    }
    fn array<const N: usize>(&mut self) -> Result<[u8; N]> {
        Ok(self.bytes(N)?.try_into().unwrap())
    }
    fn byte(&mut self) -> Result<u8> { Ok(self.array::<1>()?[0]) }
    fn bank(&mut self)->Result<mirror::Bank>{
        Ok((u64::from_le_bytes(self.array()?),u64::from_le_bytes(self.array()?)))
    }
    fn account(&mut self,with_rent:bool)->Result<Option<mirror::Account<&'a [u8]>>>{
        match self.byte()? {
            0=>Ok(None),
            1=>{
                let owner=self.array()?;
                let lamports=u64::from_le_bytes(self.array()?);
                if lamports==0{return Err("noncanonical deletion");}
                let executable=match self.byte()?{0=>false,1=>true,_=>return Err("invalid executable flag")};
                let size=u32::from_le_bytes(self.array()?) as usize;
                let data=self.bytes(size)?;
                let rent_epoch=if with_rent{Some(u64::from_le_bytes(self.array()?))}else{None};
                Ok(Some(mirror::Account{owner,lamports,executable,data,rent_epoch}))
            }
            _=>Err("invalid account presence"),
        }
    }
}

fn principal(market: u8) -> Result<u64> {
    match market {
        3 => Ok(300_000_000), 1 | 11 | 51 => Ok(100_000_000),
        25 | 27 | 37 | 39 => Ok(50_000_000), 40 | 53 => Ok(20_000_000),
        _ => Err("unsupported market"),
    }
}

fn scoped_principal(market: u8, supplied: u64) -> Result<u64> {


    let expected = match market {
        2 | 21 | 36 => 8_000_000,
        6 | 12 | 13 | 14 | 15 | 17 | 19 | 20 | 32 | 34 | 50 | 52 | 57 | 59 => 25_000_000,
        28 => 20_000,
        _ => { principal(market)?; return Ok(supplied); }
    };
    if supplied != expected { return Err("unqualified added-market principal"); }
    Ok(supplied)
}


struct Layout {
    market:u8,
    template: Vec<u8>,
    collateral_floor: Option<usize>,
    swaps: Vec<usize>,
    reserve_amount: usize,
}
impl Layout {
    fn prepare(message: &[u8], market: u8, cleanup: bool) -> Result<Self> {
        return Self::with_principal(message, market, cleanup, principal(market)?);
    }
    fn with_principal(message: &[u8], market: u8, cleanup: bool, debt: u64) -> Result<Self> {
        if debt == 0 { return Err("zero layout principal"); }
        let mut m = Cursor(message);
        if message.len() > MAX_MESSAGE || m.bytes(3)? != [0x81,1,0] { return Err("unsupported v1 header"); }
        let readonly = m.byte()?;
        if u32::from_le_bytes(m.array()?) != 15 { return Err("unsupported resource config"); }
        m.bytes(32)?;
        let count = m.byte()? as usize;
        let keys = m.byte()? as usize;
        if !(1..=64).contains(&count) || !(1..=64).contains(&keys) || readonly as usize >= keys {
            return Err("invalid account or instruction count");
        }
        let addresses = m.bytes(keys*32)?;
        let mut seen = std::collections::HashSet::new();
        if !addresses.chunks_exact(32).all(|key| seen.insert(key)) { return Err("duplicate key"); }
        m.bytes(16)?;
        let headers = m.bytes(count*4)?;
        let mut floor = None;
        let mut swaps = Vec::new();
        let mut reserve = None;
        let mut flash = Vec::new();
        for (i, h) in headers.chunks_exact(4).enumerate() {
            let indices=m.bytes(h[1] as usize)?;
            if h[0] as usize >= keys || indices.iter().any(|&k| k as usize >= keys) {
                return Err("invalid account reference");
            }
            let offset = message.len()-m.0.len();
            let data = m.bytes(u16::from_le_bytes([h[2],h[3]]) as usize)?;
            if data.starts_with(LIQ) {
                if cleanup || data.len()!=43 || floor.replace(offset+16).is_some() ||
                    data[8..16]!=debt.to_le_bytes() { return Err("invalid protected liquidation"); }
            } else if data.starts_with(BORROW) || data.starts_with(REPAY) {
                if data.len()!=16 || data[8..]!=debt.to_le_bytes() { return Err("invalid flash principal"); }
                flash.push((i,data.starts_with(REPAY)));
            } else if data.starts_with(TWO_HOP) {
                let key=|index:u8| &addresses[32*usize::from(index)..32*(usize::from(index)+1)];
                if !matches!(market,13|14|21|36|52|59) || indices.len()!=24 || key(h[0])!=WHIRLPOOL ||
                    key(indices[0])!=JUPSOL_SOL || key(indices[1])!=SOL_USDC || data.len()!=60 ||
                    data[24..27]!=[u8::from(cleanup),0,1] || data[59]!=0 ||
                    data[27..43]!=(if cleanup {79226673515401279992447579055u128} else {0}).to_le_bytes() ||
                    data[43..59]!=(if cleanup {4295048016u128} else {0}).to_le_bytes() {
                    return Err("invalid two-hop repayment layout");
                }
                swaps.push(offset+8);
            } else if data.starts_with(SWAP) {
                if data.len()!=43 || data[40]!=u8::from(cleanup) || data[41]>1 || data[42]!=0 {
                    return Err("invalid swap type");
                }
                swaps.push(offset+8);
            }
            if i+1==count {
                if data.len()!=10 || data[0]!=12 || data[9]!=6 { return Err("missing terminal USDC transfer"); }
                reserve=Some(offset+1);
            }
        }
        if !m.0.is_empty() || (cleanup && !flash.is_empty()) ||
            (!cleanup && (floor.is_none() || swaps.is_empty() || flash.len()!=2 ||
                flash[0].1 || !flash[1].1 || flash[1].0!=count-2)) { return Err("unexpected route layout"); }
        Ok(Self{market,template:message.to_vec(),collateral_floor:floor,swaps,reserve_amount:reserve.ok_or("missing reserve")?})
    }
    fn build(&self, input: &mut Cursor<'_>) -> Result<Vec<u8>> {
        let mut out=self.template.clone();
        let hash=input.array::<32>()?;
        if hash==[0;32] { return Err("missing blockhash"); }
        out[8..40].copy_from_slice(&hash);
        if let Some(i)=self.collateral_floor {
            let floor=input.array::<16>()?;
            if u128::from_le_bytes(floor)==0 { return Err("missing liquidation floor"); }
            out[i..i+16].copy_from_slice(&floor);
        }
        for index in self.swaps.iter().flat_map(|i| [*i,*i+8]).chain([self.reserve_amount]) {
            let bound=input.array::<8>()?;
            if u64::from_le_bytes(bound)==0 { return Err("zero output or bound"); }
            out[index..index+8].copy_from_slice(&bound);
        }
        if !input.0.is_empty() { return Err("trailing candidate fields"); }
        Ok(out)
    }
}

#[derive(Default)]
struct Engine {
    invalid_authority:bool,
    generation:u64, layouts:HashMap<Key,Layout>, mirror:mirror::Mirror,
    export:projection::Exporter,
    market_plan:Option<market_plan::MarketPlan>,


    scoped:HashMap<Key,(mirror::Bank,Vec<Key>,Layout)>, dependents:HashMap<Key,HashSet<Key>>,
}
impl Engine {
    fn forget(&mut self,revision:&Key){
        if let Some((_,keys,_))=self.scoped.remove(revision){
            for key in keys {
                if let Some(users)=self.dependents.get_mut(&key){
                    users.remove(revision);
                    if users.is_empty(){self.dependents.remove(&key);}
                }
            }
        }
    }
    fn advance_root(&mut self,next:mirror::Bank)->Result<()> {


        let mut rebase=Vec::new();
        let mut retire=Vec::new();
        for (revision,(base,keys,_)) in &self.scoped {
            if self.mirror.descends_from(next,*base) {
                let origin=self.mirror.view(*base,keys)?;
                if self.mirror.view(next,keys)?==origin {rebase.push(*revision);}
                else {retire.push(*revision);}
            } else if !self.mirror.descends_from(*base,next) {
                retire.push(*revision);
            }
        }
        self.mirror.advance(next)?;
        for revision in rebase {
            self.scoped.get_mut(&revision).unwrap().0=next;
        }
        for revision in retire {self.forget(&revision);}
        Ok(())
    }
    fn request(&mut self, frame: &[u8]) -> Result<Vec<u8>> {
        let mut input=Cursor(frame);
        if input.byte()? != 1 { return Err("unsupported interface"); }
        let operation=input.byte()?;
        let generation=u64::from_le_bytes(input.array()?);
        if operation==0 {
            if generation<=self.generation || !input.0.is_empty() { return Err("invalid generation transition"); }
            self.layouts.clear();
            self.scoped.clear();
            self.dependents.clear();
            self.mirror=mirror::Mirror::default();
            self.export=projection::Exporter::default();
            self.market_plan=None;
            self.invalid_authority=false;
            self.generation=generation;
            return Ok(vec![]);
        }
        if generation==0 || generation!=self.generation { return Err("stale generation"); }
        if self.invalid_authority{return Err("graph authority requires a new generation");}
        if operation==18 {
            if !input.0.is_empty(){return Err("trailing statistics input");}
            let c=&self.mirror.copies;
            return Ok([c.installed,c.bytes,c.reused,c.ignored].iter()
                .flat_map(|n|n.to_le_bytes()).collect());
        }
        if operation==19 {
            if self.market_plan.is_some() {return Err("market plan already configured");}
            let count=u16::from_le_bytes(input.array()?) as usize;
            if count==0 || count>16384 || input.0.len()!=count*34 {return Err("invalid graph binding count");}
            let expanded=input.0.chunks_exact(34).any(|row|!market_plan::MARKETS.contains(&row[0]));
            let markets:&[u8]=if expanded{&market_plan::EXPANDED_MARKETS}else{&market_plan::MARKETS};
            let mut graph=market_plan::MarketPlan::for_markets(markets);
            let mut seen=HashSet::new();
            for _ in 0..count {
                let market=input.byte()?;
                let code=input.byte()?;
                let key=input.array()?;
                if !seen.insert((market,code,key)){return Err("duplicate graph binding");}
                let stage=market_plan::MarketPlan::account_stage(code)?;
                graph.bind(market_plan::Node{market,stage},key)?;
            }
            for &m in markets {
                for stage in [0,1,2,7] {
                    if !seen.iter().any(|(market,code,_)|(*market,*code)==(m,stage)){
                        return Err("incomplete graph binding");
                    }
                }
                if graph.revision(market_plan::Node{market:m,stage:market_plan::Stage::QuoteSecond}).is_some()
                    && !seen.iter().any(|(market,code,_)|(*market,*code)==(m,6)){
                    return Err("missing second quote leg");
                }
            }
            self.market_plan=Some(graph);
            return Ok(vec![]);
        }
        if operation==21 || operation==22 {
            let graph=self.market_plan.as_mut().ok_or("market graph unavailable")?;
            let category=market_plan::MarketPlan::external_input(input.byte()?)?;
            let market=input.byte()?;
            let epoch=input.array()?;
            if operation==21 {
                if !input.0.is_empty(){return Err("trailing graph authority fields");}
                graph.register_owner(category,market,epoch)?;
            }else{
                let version=u64::from_le_bytes(input.array()?);
                let digest=input.array()?;
                if !input.0.is_empty(){return Err("trailing graph input fields");}
                match graph.observe(category,market,epoch,version,digest) {
                    Err(error)=>{self.invalid_authority=true;return Err(error);}
                    Ok(true)=>{
                        self.layouts.retain(|_,layout|market!=0 && layout.market!=market);
                        let retired:Vec<_>=self.scoped.iter().filter_map(|(id,(_,_,layout))|
                            (market==0 || layout.market==market).then_some(*id)).collect();
                        for id in retired{self.forget(&id);}
                        return Ok(vec![1]);
                    }
                    Ok(false)=>return Ok(vec![0]),
                }
            }
            return Ok(vec![]);
        }
        if operation==17 || operation==20 {
            if operation==20 && self.market_plan.is_none(){return Err("market graph unavailable");}
            if operation==17 && self.market_plan.is_some(){return Err("graph-bound cursor requires node revisions");}
            let bank=input.bank()?;
            let previous=u64::from_le_bytes(input.array()?);
            if input.0.len()%32!=0 || input.0.len()>4096*32{return Err("invalid export keys");}
            let keys=input.0.chunks_exact(32).map(|k|k.try_into().unwrap()).collect();
            let rows=self.export.encode(&self.mirror,bank,previous,keys)?;
            if operation==17{return Ok(rows);}
            let graph=self.market_plan.as_mut().unwrap();
            let affected=graph.advance(self.export.effective_changes.iter().copied().map(market_plan::Input::Account),rows[0]==0)?;
            let mut out=Vec::with_capacity(2+10*affected.len()+rows.len());
            if out.capacity()>MAX_FRAME{return Err("graph projection exceeds frame limit");}
            out.extend((affected.len() as u16).to_le_bytes());
            for node in affected {
                out.extend([node.market,node.stage as u8]);
                out.extend(graph.revision(node).unwrap().to_le_bytes());
            }
            out.extend(rows);
            return Ok(out);
        }
        if (4..=10).contains(&operation) || (14..=16).contains(&operation){
            let bank=input.bank()?;
            if !matches!(operation,6|10|15|16) {self.layouts.clear();}
            match operation {
                4|14=>{
                    let count=u16::from_le_bytes(input.array()?) as usize;
                    if count==0 || count>4096 {return Err("invalid snapshot size");}
                    let mut accounts=HashMap::new();
                    for _ in 0..count{
                        if accounts.insert(input.array()?,input.account(operation==14)?.map(mirror::Account::into_owned)).is_some(){return Err("duplicate snapshot key");}
                    }
                    if !input.0.is_empty(){return Err("trailing snapshot data");}
                    self.mirror.bootstrap(bank,accounts)?;
                }
                5=>{let parent=input.bank()?;if !input.0.is_empty(){return Err("trailing parent data");}self.mirror.parent(bank,parent)?;}
                6|15=>{
                    let key=input.array()?;
                    let v=u64::from_le_bytes(input.array()?);
                    let a=input.account(operation==15)?;
                    if !input.0.is_empty(){return Err("trailing write data");}
                    match self.mirror.write_borrowed(bank,key,v,a) {
                        Ok(mirror::WriteOutcome::Ignored)=>return Ok(vec![]),
                        Ok(mirror::WriteOutcome::Applied)=>self.layouts.clear(),
                        Err(error)=>{
                            self.layouts.clear();
                            self.scoped.clear();
                            self.dependents.clear();
                            return Err(error);
                        }
                    }
                    if let Some(users)=self.dependents.get(&key).cloned(){
                        for id in users{self.forget(&id);}
                    }
                }
                10|16=>{
                    if input.0.len()%32!=0 || input.0.len()>4096*32{return Err("invalid dependency list");}
                    let keys=input.0.chunks_exact(32).map(|k|k.try_into().unwrap()).collect::<Vec<Key>>();
                    let values=self.mirror.view(bank,&keys)?;
                    let mut output=Vec::new();
                    for a in values{
                        if let Some(a)=a{
                            if output.len()+54+a.data.len()>MAX_FRAME{return Err("view exceeds frame limit");}
                            output.push(1);output.extend(a.owner);output.extend(a.lamports.to_le_bytes());
                            output.push(u8::from(a.executable));output.extend((a.data.len() as u32).to_le_bytes());output.extend(&a.data);
                            if operation==16{output.extend(a.rent_epoch.ok_or("rent epoch not captured")?.to_le_bytes());}
                        }else{output.push(0);}
                    }
                    return Ok(output);
                }
                _=>{
                    if !input.0.is_empty(){return Err("trailing bank data");}
                    match operation {7=>self.mirror.complete(bank)?,8=>{
                        self.mirror.dead(bank)?;
                        let retired:Vec<_>=self.scoped.iter().filter_map(|(id,(base,keys,_))|
                            self.mirror.view(*base,keys).is_err().then_some(*id)).collect();
                        for id in retired {self.forget(&id);}
                    },_=>self.advance_root(bank)?}
                }
            }
            return Ok(vec![]);
        }
        let revision=input.array::<32>()?;
        if revision==[0;32] {return Err("missing dependency revision");}
        match operation {
            11|23=>{
                let bank=input.bank()?;
                let market=input.byte()?;
                let cleanup=match input.byte()?{0=>false,1=>true,_=>return Err("invalid phase")};


                let debt = if operation == 23 { scoped_principal(market, u64::from_le_bytes(input.array()?))? } else { principal(market)? };
                let n=u16::from_le_bytes(input.array()?) as usize;
                if n==0 || n>512 || self.scoped.len()+self.layouts.len()>=64 ||
                    self.scoped.contains_key(&revision) || self.layouts.contains_key(&revision){return Err("invalid scoped layout");}
                let keys=(0..n).map(|_|input.array::<32>()).collect::<Result<Vec<_>>>()?;
                self.mirror.view(bank,&keys)?;
                let layout=Layout::with_principal(input.0,market,cleanup,debt)?;
                let static_count=input.0[41] as usize;
                if !input.0[42..42+32*static_count].chunks_exact(32).all(|k|keys.iter().any(|a|a==k)){
                    return Err("incomplete structural dependencies");
                }
                for key in &keys{self.dependents.entry(*key).or_default().insert(revision);}
                self.scoped.insert(revision,(bank,keys,layout));
                Ok(vec![])
            }
            12=>{
                let bank=input.bank()?;
                let (base,keys,layout)=self.scoped.get(&revision).ok_or("unknown scoped revision")?;
                if !self.mirror.descends_from(bank,*base){return Err("fork or root changed");}

                if self.mirror.view(bank,keys)?!=self.mirror.view(*base,keys)?{return Err("economic inputs changed");}
                layout.build(&mut input)
            }
            1 => {
                let market=input.byte()?;
                let cleanup=match input.byte()? {0=>false,1=>true,_=>return Err("invalid phase")};
                if self.layouts.len()+self.scoped.len()>=64 || self.layouts.contains_key(&revision) || self.scoped.contains_key(&revision) { return Err("capacity or duplicate context"); }
                self.layouts.insert(revision,Layout::prepare(input.0,market,cleanup)?);
                Ok(vec![])
            }
            2 => self.layouts.get(&revision).ok_or("unknown dependency revision")?.build(&mut input),
            3 if input.0.is_empty() => { self.layouts.remove(&revision); self.forget(&revision); Ok(vec![]) },
            _ => Err("unsupported operation"),
        }
    }
}
#[cfg(target_arch = "wasm32")]
mod actor_abi;

#[cfg(not(target_arch = "wasm32"))]
fn main() -> io::Result<()> {
    let mut engine=Engine::default();
    let mut stdin=io::stdin().lock();
    let mut stdout=io::stdout().lock();
    loop {
        let mut header=[0;4];
        if stdin.read(&mut header[..1])?==0 { return Ok(()); }
        stdin.read_exact(&mut header[1..])?;
        let len=u32::from_le_bytes(header) as usize;
        if len>MAX_FRAME {return Err(io::Error::new(io::ErrorKind::InvalidData,"oversize frame"));}
        let mut frame=vec![0;len];
        stdin.read_exact(&mut frame)?;
        let (status, payload)=match engine.request(&frame){Ok(v)=>(0,v),Err(s)=>(1,s.as_bytes().to_vec())};
        stdout.write_all(&((1+payload.len()) as u32).to_le_bytes())?;
        stdout.write_all(&[status])?;
        stdout.write_all(&payload)?;
        stdout.flush()?;
    }
}

#[cfg(test)]
mod scoped_tests {
    use super::*;
    #[test]
    fn added_actor_layouts_bind_the_qualified_debt_amount() {
        for (market, debt) in [(2,8_000_000),(21,8_000_000),(36,8_000_000),(28,20_000),(17,25_000_000),(59,25_000_000)] {
            assert_eq!(scoped_principal(market,debt),Ok(debt));
            assert!(scoped_principal(market,debt+1).is_err());
            assert!(principal(market).is_err());
        }
        assert!(scoped_principal(60,25_000_000).is_err());
        assert_eq!(scoped_principal(3,300_000_000),Ok(300_000_000));
    }
    fn bank(slot:u64)->Vec<u8>{[slot.to_le_bytes(),slot.to_le_bytes()].concat()}
    fn request(engine:&mut Engine,op:u8,body:&[u8])->Result<Vec<u8>>{
        engine.request(&[&[1,op][..],&1u64.to_le_bytes(),body].concat())
    }
    #[test]
    fn two_hop_layout_only_patches_bounds_on_the_reviewed_bridge() {
        let mut wire=vec![0x81,1,0,0];
        wire.extend(15u32.to_le_bytes());wire.extend([1;32]);wire.extend([2,4]);
        for k in [WHIRLPOOL,JUPSOL_SOL,SOL_USDC,&[4;32]] {wire.extend(k);}
        wire.extend([0;16]);wire.extend([0,24,60,0,3,0,10,0]);
        let accounts=wire.len();
        wire.extend([1,2]);wire.extend([3;22]);
        let offset=wire.len();
        let mut swap=[0u8;60];swap[..8].copy_from_slice(TWO_HOP);
        swap[8..16].copy_from_slice(&10u64.to_le_bytes());swap[16..24].copy_from_slice(&5u64.to_le_bytes());
        swap[24..27].copy_from_slice(&[1,0,1]);
        swap[27..43].copy_from_slice(&79226673515401279992447579055u128.to_le_bytes());
        swap[43..59].copy_from_slice(&4295048016u128.to_le_bytes());wire.extend(swap);
        wire.push(12);wire.extend(1u64.to_le_bytes());wire.push(6);
        let layout=Layout::with_principal(&wire,14,true,1).unwrap();
        assert_eq!(layout.swaps,vec![offset+8]);
        assert!(Layout::with_principal(&wire,1,true,1).is_err());
        for i in [42,accounts,accounts+1,offset+24,offset+25,offset+26,offset+27,offset+43,offset+59] {
            let mut changed=wire.clone();changed[i]^=1;
            assert!(Layout::with_principal(&changed,14,true,1).is_err());
        }
    }
    #[test]
    fn expanded_graph_requires_every_registered_vault_and_both_legs_where_needed() {
        let mut bindings=Vec::new();
        for m in market_plan::EXPANDED_MARKETS {
            for stage in [0,1,2,6,7] {
                if stage==6 && matches!(m,1|11|13|15|25|40){continue;}
                bindings.extend([m,stage]);
                bindings.extend([m;32]);
            }
        }
        let frame=|b:&[u8]|[&((b.len()/34) as u16).to_le_bytes()[..],b].concat();
        let mut engine=Engine::default();
        request(&mut engine,0,&[]).unwrap();
        assert!(request(&mut engine,19,&frame(&bindings[..bindings.len()-34])).is_err());
        request(&mut engine,19,&frame(&bindings)).unwrap();
        let graph=engine.market_plan.as_ref().unwrap();
        assert_eq!(graph.revision(market_plan::Node{market:17,stage:market_plan::Stage::QuoteSecond}),Some(0));
        assert_eq!(graph.revision(market_plan::Node{market:13,stage:market_plan::Stage::QuoteSecond}),None);
        let owner=[&[2,59][..],&[1;32]].concat();
        request(&mut engine,21,&owner).unwrap();
        let unknown=[&[2,60][..],&[1;32]].concat();
        assert!(request(&mut engine,21,&unknown).is_err());
    }
    #[test]
    fn external_owner_versions_publish_only_affected_market_descendants() {
        use market_plan::{Node,Stage};
        let mut e=Engine::default();
        request(&mut e,0,&[]).unwrap();
        let mut bindings=Vec::new();
        for m in market_plan::MARKETS {
            for stage in [0,1,2,6,7] {
                if stage==6 && matches!(m,1|11|25|40){continue;}
                bindings.extend([m,stage]);bindings.extend([7;32]);
            }
        }
        let count=(bindings.len()/34) as u16;
        request(&mut e,19,&[&count.to_le_bytes()[..],&bindings].concat()).unwrap();
        let authority=[&[2,3][..],&[1;32]].concat();
        let update=|v:u64,d:u8|[&authority[..],&v.to_le_bytes(),&[d;32]].concat();
        request(&mut e,21,&authority).unwrap();
        assert!(request(&mut e,21,&authority).is_err());
        let root=bank(10);
        request(&mut e,14,&[&root[..],&[1,0],&[7;32],&[0]].concat()).unwrap();
        let export=|cursor:u64|[&root[..],&cursor.to_le_bytes(),&[7;32]].concat();
        assert_eq!(&request(&mut e,20,&export(0)).unwrap()[..2],&106u16.to_le_bytes());
        request(&mut e,22,&update(1,1)).unwrap();
        request(&mut e,22,&update(1,1)).unwrap();
        let delta=request(&mut e,20,&export(1)).unwrap();
        assert_eq!(&delta[..2],&7u16.to_le_bytes());
        for (index,stage) in (4..=10).enumerate(){
            assert_eq!(&delta[2+index*10..4+index*10],&[3,stage]);
        }
        request(&mut e,22,&update(2,1)).unwrap();
        assert_eq!(&request(&mut e,20,&export(2)).unwrap()[..2],&[0,0]);
        let graph=e.market_plan.as_ref().unwrap();
        assert_eq!(graph.revision(Node{market:1,stage:Stage::Economics}),Some(1));
        assert!(request(&mut e,22,&update(2,2)).is_err());
        assert!(request(&mut e,20,&export(3)).is_err());
        assert!(request(&mut e,22,&update(3,2)).is_err());
        e.request(&[&[1,0][..],&2u64.to_le_bytes()].concat()).unwrap();
        assert!(e.market_plan.is_none() && !e.invalid_authority);
    }
    #[test]
    fn scoped_templates_require_live_ancestry_and_unchanged_inputs(){
        let mut e=Engine::default();request(&mut e,0,&[]).unwrap();
        let a=[7;32];let unrelated=[9;32];let id=[42;32];
        let root=bank(10);let child=bank(11);
        request(&mut e,4,&[&root[..],&[2,0],&a,&[0],&unrelated,&[0]].concat()).unwrap();
        let mut msg=vec![0x81,1,0,0];
        msg.extend(15u32.to_le_bytes());msg.extend([1;32]);msg.extend([1,1]);msg.extend(a);
        msg.extend([0;16]);msg.extend([0,0,10,0,12]);msg.extend(1u64.to_le_bytes());msg.push(6);
        let install=[&id[..],&root,&[1,1,1,0],&a,&msg].concat();
        request(&mut e,11,&install).unwrap();
        let terms=[&[1;32][..],&1u64.to_le_bytes()].concat();
        assert!(request(&mut e,2,&[&id[..],&terms].concat()).is_err());
        request(&mut e,5,&[&child[..],&root].concat()).unwrap();
        request(&mut e,6,&[&child[..],&unrelated,&1u64.to_le_bytes(),&[0]].concat()).unwrap();
        request(&mut e,7,&child).unwrap();
        assert_eq!(request(&mut e,12,&[&id[..],&child,&terms].concat()).unwrap(),msg);


        request(&mut e,9,&child).unwrap();
        assert_eq!(request(&mut e,12,&[&id[..],&child,&terms].concat()).unwrap(),msg);
        let sibling=bank(13);
        request(&mut e,5,&[&sibling[..],&child].concat()).unwrap();
        request(&mut e,7,&sibling).unwrap();
        request(&mut e,8,&sibling).unwrap();
        assert!(request(&mut e,12,&[&id[..],&sibling,&terms].concat()).is_err());
        request(&mut e,6,&[&bank(12)[..],&a,&1u64.to_le_bytes(),&[0]].concat()).unwrap();
        assert!(request(&mut e,12,&[&id[..],&root,&terms].concat()).is_err());
        assert!(e.dependents.is_empty());
    }
}
