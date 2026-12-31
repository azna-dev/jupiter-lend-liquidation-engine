

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub type Address = [u8; 32];
pub type Bank = (u64, u64);
#[derive(Debug, PartialEq, Eq)]
pub enum WriteOutcome {
    Applied,
    Ignored,
}
type Result<T> = std::result::Result<T, &'static str>;
const MAX_BANKS: usize = 128;
const MAX_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Account<D=Vec<u8>> {
    pub owner: Address,
    pub lamports: u64,
    pub executable: bool,
    pub rent_epoch:Option<u64>,
    pub data: D,
}
impl<D: AsRef<[u8]>> Account<D> {
    pub fn borrowed(&self) -> Account<&[u8]> {
        Account { owner:self.owner, lamports:self.lamports, executable:self.executable,
            rent_epoch:self.rent_epoch, data:self.data.as_ref() }
    }
}
impl Account<&[u8]> {
    pub fn into_owned(self) -> Account {
        Account { owner:self.owner, lamports:self.lamports, executable:self.executable,
            rent_epoch:self.rent_epoch, data:self.data.to_vec() }
    }
}
#[derive(Default)]
pub struct CopyCounts {
    pub installed:u64,
    pub bytes:u64,
    pub reused:u64,
    pub ignored:u64,
}
#[derive(Default)]
struct Delta {
    parent: Option<Bank>,
    complete: bool,
    dead: bool,
    writes: HashMap<Address, (u64, Option<Arc<Account>>)>,
}
#[derive(Default)]
pub struct Mirror {
    root: Option<Bank>,
    base: HashMap<Address, Option<Arc<Account>>>,
    deltas: HashMap<Bank, Delta>,
    bytes: usize,
    invalid: bool,
    pub copies: CopyCounts,
}
impl Mirror {
    fn delta(&mut self, bank: Bank) -> Result<&mut Delta> {
        if self.invalid { return Err("generation invalid"); }
        if !self.deltas.contains_key(&bank) && self.deltas.len()>=MAX_BANKS {
            self.invalid=true;
            return Err("rebootstrap required");
        }
        Ok(self.deltas.entry(bank).or_default())
    }
    fn poison<T>(&mut self) -> Result<T> {
        self.invalid=true;
        Err("conflicting source evidence; rebootstrap required")
    }
    pub fn bootstrap(&mut self, root: Bank, accounts: HashMap<Address,Option<Account>>) -> Result<()> {
        if self.invalid || self.root.is_some() || accounts.is_empty() || accounts.len()>4096 {
            return Err("invalid bootstrap");
        }
        let bytes=accounts.values().flatten().map(|a|a.data.len()+64).sum::<usize>();
        if bytes>MAX_BYTES-self.bytes { return self.poison(); }
        self.bytes+=bytes;
        self.copies.installed+=accounts.values().flatten().count() as u64;
        self.copies.bytes+=accounts.values().flatten().map(|a|a.data.len() as u64).sum::<u64>();
        self.root=Some(root);
        self.base=accounts.into_iter().map(|(key,value)|(key,value.map(Arc::new))).collect();
        Ok(())
    }
    pub fn parent(&mut self, bank:Bank, parent:Bank) -> Result<()> {
        if bank.0<=parent.0 {return self.poison();}
        let delta=self.delta(bank)?;
        if delta.parent.is_some_and(|p|p!=parent){return self.poison();}
        delta.parent=Some(parent);
        Ok(())
    }
    #[cfg(test)]
    pub fn write(&mut self,bank:Bank,key:Address,version:u64,row:Option<Account>)->Result<WriteOutcome>{
        self.write_borrowed(bank,key,version,row.as_ref().map(Account::borrowed))
    }
    pub fn write_borrowed(&mut self,bank:Bank,key:Address,version:u64,row:Option<Account<&[u8]>>)->Result<WriteOutcome>{
        if self.invalid {return Err("generation invalid");}
        if self.root.is_some_and(|r|bank.0<=r.0) {self.copies.ignored+=1;return Ok(WriteOutcome::Ignored);}
        let before=self.bytes;
        let delta=self.delta(bank)?;
        if delta.dead {self.copies.ignored+=1;return Ok(WriteOutcome::Ignored);}
        if let Some((old_version,old))=delta.writes.get_mut(&key) {
            if version<*old_version {self.copies.ignored+=1;return Ok(WriteOutcome::Ignored);}
            let equal=old.as_deref().map(Account::borrowed)==row;
            if version==*old_version {
                if !equal {return self.poison();}
                self.copies.ignored+=1;return Ok(WriteOutcome::Ignored);
            }
            if delta.complete {return self.poison();}
            if equal {
                *old_version=version;
                self.copies.reused+=1;
                return Ok(WriteOutcome::Ignored);
            }
        }
        if delta.complete {return self.poison();}
        let old_size=delta.writes.get(&key).map_or(0,|(_,a)|a.as_ref().map_or(64,|x|x.data.len()+64));
        let bytes=row.as_ref().map_or(0,|x|x.data.len());
        let total=before-old_size+bytes+64;
        if total>MAX_BYTES || (!delta.writes.contains_key(&key) && delta.writes.len()>=4096) {return self.poison();}


        let present=row.is_some();
        delta.writes.insert(key,(version,row.map(|a|Arc::new(a.into_owned()))));
        self.bytes=total;
        self.copies.installed+=u64::from(present);
        self.copies.bytes+=bytes as u64;
        Ok(WriteOutcome::Applied)
    }
    pub fn complete(&mut self, bank:Bank) -> Result<()> {self.delta(bank)?.complete=true; Ok(())}
    pub fn dead(&mut self, bank:Bank) -> Result<()> {
        if self.root==Some(bank){return self.poison();}
        self.delta(bank)?.dead=true;
        Ok(())
    }
    pub fn advance(&mut self, next:Bank) -> Result<()> {
        if self.root==Some(next) && !self.invalid {return Ok(());}
        let keys:Vec<_>=self.base.keys().copied().collect();
        let values=self.projection(next,&keys)?;
        self.base=keys.into_iter().zip(values).collect();
        self.root=Some(next);
        self.deltas.retain(|bank,_|bank.0>next.0);
        self.bytes=self.base.values().flatten().map(|a|a.data.len()+64).sum::<usize>()
            +self.deltas.values().flat_map(|d|d.writes.values()).map(|(_,v)|v.as_ref().map_or(64,|a|a.data.len()+64)).sum::<usize>();
        Ok(())
    }
    fn rows(&self, bank:Bank, keys:&[Address]) -> Result<Vec<&Option<Arc<Account>>>> {
        if self.invalid || keys.is_empty() || keys.len()>4096 {return Err("invalid view");}
        let root=self.root.ok_or("snapshot missing")?;
        let mut current=bank;
        let mut ancestry=Vec::new();
        while current!=root {
            let delta=self.deltas.get(&current).ok_or("missing lineage")?;
            if current.0<=root.0 || delta.dead || !delta.complete {return Err("unusable bank");}
            ancestry.push(delta);
            current=delta.parent.ok_or("ambiguous parent")?;
        }
        let mut unique=HashSet::new();
        keys.iter().map(|k|{
            if !unique.insert(k){return Err("duplicate dependency");}
            let base=self.base.get(k).ok_or("dependency outside snapshot closure")?;
            let a=ancestry.iter().find_map(|d|d.writes.get(k).map(|(_,a)|a)).unwrap_or(base);
            Ok(a)
        }).collect()
    }
    pub fn view(&self,bank:Bank,keys:&[Address])->Result<Vec<Option<&Account>>> {
        Ok(self.rows(bank,keys)?.into_iter().map(Option::as_deref).collect())
    }


    pub fn projection(&self,bank:Bank,keys:&[Address])->Result<Vec<Option<Arc<Account>>>> {
        Ok(self.rows(bank,keys)?.into_iter().cloned().collect())
    }
    pub fn descends_from(&self, mut bank:Bank, ancestor:Bank)->bool {
        if self.invalid || self.root.is_none(){return false;}
        while bank!=ancestor {
            if Some(bank)==self.root || bank.0<=ancestor.0{return false;}
            let Some(delta)=self.deltas.get(&bank) else{return false};
            if !delta.complete || delta.dead{return false;}
            let Some(parent)=delta.parent else{return false};
            bank=parent;
        }
        Some(bank)==self.root || self.deltas.get(&bank).is_some_and(|d|d.complete && !d.dead)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn account(n:u8)->Option<Account>{Some(Account{owner:[1;32],lamports:n.into(),executable:false,rent_epoch:None,data:vec![n]})}
    #[test]
    fn buffered_updates_forks_deletion_and_generation_loss(){
        let mut m=Mirror::default();let key=[7;32];let root=(10,99);let a=(11,1);let b=(11,2);let c=(13,3);
        assert_eq!(m.write(a,key,3,account(3)),Ok(WriteOutcome::Applied));
        assert_eq!(m.write(a,key,2,account(2)),Ok(WriteOutcome::Ignored));
        assert_eq!(m.write(a,key,3,account(3)),Ok(WriteOutcome::Ignored));
        m.bootstrap(root,HashMap::from([(key,account(1))])).unwrap();
        m.parent(a,root).unwrap();m.parent(b,root).unwrap();m.parent(c,b).unwrap();
        m.write(b,key,4,None).unwrap();m.write(c,key,6,account(6)).unwrap();
        assert!(m.view(c,&[key]).is_err());
        for bank in [c,a,b]{m.complete(bank).unwrap();}
        assert_eq!(m.view(a,&[key]).unwrap()[0],account(3).as_ref());
        assert_eq!(m.view(b,&[key]).unwrap()[0],None);
        assert_eq!(m.view(c,&[key]).unwrap()[0],account(6).as_ref());
        m.dead(b).unwrap();assert!(m.view(c,&[key]).is_err());
        assert!(m.view(a,&[[9;32]]).is_err());
        assert!(m.write(a,key,3,account(8)).is_err());assert!(m.view(a,&[key]).is_err());
    }
    #[test]
    fn equal_and_older_writes_do_not_copy_payloads_or_lose_the_latest_version(){
        let root=(10,1);let child=(11,2);let key=[8;32];let mut m=Mirror::default();
        m.bootstrap(root,HashMap::from([(key,account(5))])).unwrap();
        m.parent(child,root).unwrap();
        let body=[9u8;16384];
        let value=Account{owner:[1;32],lamports:7,executable:false,rent_epoch:Some(0),data:&body[..]};
        assert_eq!(m.write_borrowed(child,key,2,Some(value.clone())),Ok(WriteOutcome::Applied));
        assert_eq!(m.write_borrowed(child,key,4,Some(value.clone())),Ok(WriteOutcome::Ignored));
        assert_eq!(m.write_borrowed(child,key,3,None),Ok(WriteOutcome::Ignored));
        m.complete(child).unwrap();
        assert_eq!(m.write_borrowed(child,key,4,Some(value)),Ok(WriteOutcome::Ignored));
        assert_eq!((m.copies.installed,m.copies.bytes,m.copies.reused,m.copies.ignored),(2,16385,1,2));
        assert_eq!(m.view(child,&[key]).unwrap()[0].unwrap().data.len(),16384);
        assert!(m.write_borrowed(child,key,4,None).is_err());
        assert!(m.projection(child,&[key]).is_err());
    }
    #[test]
    fn projection_survives_retirement_without_copying_buffers(){
        let key=[3;32];let root=(10,1);let next=(11,2);let later=(12,3);
        let mut m=Mirror::default();m.bootstrap(root,HashMap::from([(key,account(7))])).unwrap();
        let lease=m.projection(root,&[key]).unwrap();
        m.parent(next,root).unwrap();m.complete(next).unwrap();m.advance(next).unwrap();
        let promoted=m.projection(next,&[key]).unwrap();
        assert!(Arc::ptr_eq(lease[0].as_ref().unwrap(),promoted[0].as_ref().unwrap()));
        m.parent(later,next).unwrap();m.write(later,key,7,None).unwrap();m.complete(later).unwrap();
        m.advance(later).unwrap();assert_eq!(m.projection(later,&[key]).unwrap()[0],None);
        assert_eq!(lease[0].as_deref(),account(7).as_ref());
    }
}
