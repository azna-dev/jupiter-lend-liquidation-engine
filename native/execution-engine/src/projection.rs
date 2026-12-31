use std::sync::Arc;
use crate::{Key,Result,MAX_FRAME,mirror::{Mirror,Bank,Account}};




#[derive(Default)]
pub struct Exporter {
    cursor:u64,
    bank:Option<Bank>,
    keys:Vec<Key>,
    rows:Vec<Option<Arc<Account>>>,
    pub effective_changes:Vec<Key>,
}
impl Exporter {
    pub fn encode(&mut self,mirror:&Mirror,bank:Bank,previous:u64,keys:Vec<Key>)->Result<Vec<u8>> {
        let rows=mirror.projection(bank,&keys)?;
        let delta=self.cursor!=0 && self.cursor==previous && self.keys==keys &&
            self.bank.is_some_and(|base|mirror.descends_from(bank,base));
        let next=self.cursor.checked_add(1).ok_or("export cursor exhausted")?;
        let mut out=vec![u8::from(delta)];
        out.extend(next.to_le_bytes());
        out.extend(0u16.to_le_bytes());
        let mut count=0u16;
        let mut full_size=0usize;
        let mut effective=Vec::new();
        for (i,row) in rows.iter().enumerate(){
            let bytes=row.as_ref().map_or(1,|r|54+r.data.len());
            full_size+=bytes;
            if full_size>MAX_FRAME{return Err("projection exceeds retained-byte limit");}
            if delta && match (&self.rows[i],row){
                (None,None)=>true,(Some(a),Some(b))=>Arc::ptr_eq(a,b),_=>false
            } {continue;}


            if !delta || self.rows[i]!=*row {effective.push(keys[i]);}
            if out.len()+2+bytes>MAX_FRAME{return Err("export exceeds frame limit");}
            count+=1;
            out.extend((i as u16).to_le_bytes());
            if let Some(a)=row {
                out.push(1);out.extend(a.owner);out.extend(a.lamports.to_le_bytes());
                out.push(u8::from(a.executable));out.extend((a.data.len() as u32).to_le_bytes());
                out.extend(&a.data);out.extend(a.rent_epoch.ok_or("rent epoch not captured")?.to_le_bytes());
            }else{out.push(0);}
        }
        out[9..11].copy_from_slice(&count.to_le_bytes());
        self.keys=keys;self.rows=rows;self.bank=Some(bank);self.cursor=next;
        self.effective_changes=effective;
        Ok(out)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    #[test]
    fn delta_requires_a_matching_cursor_and_lineage(){
        let mut m=Mirror::default();let mut export=Exporter::default();
        let root=(10,1);let child=(11,2);let sibling=(11,3);let keys=vec![[1;32],[2;32]];
        let account=Some(Account{owner:[5;32],lamports:1,executable:false,rent_epoch:Some(0),data:vec![7;1000]});
        m.bootstrap(root,HashMap::from([(keys[0],account.clone()),(keys[1],None)])).unwrap();
        let full=export.encode(&m,root,0,keys.clone()).unwrap();
        assert_eq!(full[0],0);assert_eq!(&full[9..11],&2u16.to_le_bytes());
        m.parent(child,root).unwrap();m.write(child,keys[1],1,account).unwrap();m.complete(child).unwrap();
        let delta=export.encode(&m,child,1,keys.clone()).unwrap();
        assert_eq!(delta[0],1);assert_eq!(&delta[9..13],&[1,0,1,0]);
        let empty=export.encode(&m,child,2,keys.clone()).unwrap();assert_eq!(empty.len(),11);
        assert_eq!(export.encode(&m,child,1,keys.clone()).unwrap()[0],0);
        m.parent(sibling,root).unwrap();m.complete(sibling).unwrap();
        assert_eq!(export.encode(&m,sibling,4,keys).unwrap()[0],0);
    }
}
