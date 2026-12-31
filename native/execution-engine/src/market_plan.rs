


use std::collections::{BTreeMap, BTreeSet, HashMap};
use crate::{Key, Result};

pub const MARKETS: [u8; 10] = [1, 3, 11, 25, 27, 37, 39, 40, 51, 53];
pub const EXPANDED_MARKETS: [u8; 28] = [1,2,3,6,11,12,13,14,15,17,19,20,21,25,27,28,32,34,36,37,39,40,50,51,52,53,57,59];

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
#[repr(u8)]
pub enum Stage {
    Runtime = 0, Eligibility, Structure, Actor, Policy, Discovery, QuoteSecond,
    QuoteFirst, Economics, Message, SignedExecution,
}
use Stage::*;
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct Node { pub market: u8, pub stage: Stage }

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub enum Input {
    Account(Key), ActorEpoch, PolicyEpoch, FeeSchedule, RuntimeEpoch, PriceMarks, Blockhash,
}

#[derive(Default)]
pub struct MarketPlan {
    inputs: HashMap<Input, BTreeSet<Node>>,
    readers: BTreeMap<Node, BTreeSet<Node>>,
    revisions: BTreeMap<Node, u64>,
    sequence: u64,
    owners: HashMap<(Input,u8), Owner>,
    pending: BTreeSet<Node>,
}
struct Owner { epoch: Key, version: u64, digest: Key }
impl MarketPlan {
    pub fn external_input(code:u8)->Result<Input> {
        match code {
            0=>Ok(Input::ActorEpoch),1=>Ok(Input::PolicyEpoch),2=>Ok(Input::FeeSchedule),
            3=>Ok(Input::RuntimeEpoch),4=>Ok(Input::PriceMarks),5=>Ok(Input::Blockhash),
            _=>Err("unknown graph input"),
        }
    }


    pub fn register_owner(&mut self,input:Input,market:u8,epoch:Key)->Result<()> {
        if epoch==[0;32] || (market!=0 && !self.revisions.contains_key(&Node{market,stage:Stage::Runtime})) ||
            self.owners.contains_key(&(input,market)) {return Err("invalid graph authority");}
        self.owners.insert((input,market),Owner{epoch,version:0,digest:[0;32]});
        Ok(())
    }
    pub fn observe(&mut self,input:Input,market:u8,epoch:Key,version:u64,digest:Key)->Result<bool> {
        let owner=self.owners.get_mut(&(input,market)).ok_or("unregistered graph authority")?;
        if owner.epoch!=epoch || version==0{return Err("invalid graph authority epoch");}
        if version==owner.version && owner.digest==digest{return Ok(false);}
        if owner.version.checked_add(1)!=Some(version){return Err("conflicting or discontinuous graph input");}
        let changed=owner.version==0 || owner.digest!=digest;
        owner.version=version;
        owner.digest=digest;
        if changed {
            let descendants=self.affected([input]);
            self.pending.extend(descendants.into_iter().filter(|n|market==0 || n.market==market));
        }
        Ok(changed)
    }
    pub fn compile() -> Self {
        Self::for_markets(&MARKETS)
    }
    pub fn for_markets(markets:&[u8]) -> Self {
        let mut plan = Self::default();
        for &market in markets {
            let two_legs = !matches!(market, 1 | 11 | 13 | 15 | 25 | 40);
            let node = |stage| Node { market, stage };
            for stage in [Runtime, Eligibility, Structure, Actor, Policy, Discovery,
                          QuoteFirst, Economics, Message, SignedExecution] {
                plan.revisions.insert(node(stage), 0);
            }
            if two_legs { plan.revisions.insert(node(QuoteSecond), 0); }
            let mut edge = |from, to| {
                plan.readers.entry(node(from)).or_default().insert(node(to));
            };
            edge(Runtime, Eligibility); edge(Runtime, Structure); edge(Runtime, QuoteFirst);
            edge(Eligibility, Discovery); edge(Structure, Discovery);

            edge(Actor, Discovery); edge(Policy, Discovery);
            if two_legs {
                edge(Runtime, QuoteSecond); edge(Discovery, QuoteSecond);
                edge(QuoteSecond, QuoteFirst);
            } else { edge(Discovery, QuoteFirst); }
            edge(QuoteFirst, Economics); edge(Economics, Message); edge(Message, SignedExecution);
            edge(Structure, Message);
            for (input, stage) in [(Input::RuntimeEpoch, Runtime),(Input::ActorEpoch, Actor),
                (Input::PolicyEpoch, Policy),(Input::FeeSchedule, Policy),
                (Input::PriceMarks, Policy),(Input::Blockhash, Message)] {
                plan.inputs.entry(input).or_default().insert(node(stage));
            }
        }
        plan
    }
    pub fn bind(&mut self, node: Node, key: Key) -> Result<()> {
        if !self.revisions.contains_key(&node) { return Err("unsupported market stage"); }
        self.inputs.entry(Input::Account(key)).or_default().insert(node);
        Ok(())
    }

    pub fn affected(&self, inputs: impl IntoIterator<Item=Input>) -> BTreeSet<Node> {
        let mut todo = Vec::new();
        for input in inputs {
            if let Some(roots) = self.inputs.get(&input) { todo.extend(roots); }
        }
        let mut affected = BTreeSet::new();
        while let Some(node) = todo.pop() {
            if affected.insert(node) {
                if let Some(children) = self.readers.get(&node) { todo.extend(children); }
            }
        }
        affected
    }
    pub fn advance(&mut self, inputs: impl IntoIterator<Item=Input>, reset: bool) -> Result<BTreeSet<Node>> {
        let mut affected = if reset { self.revisions.keys().copied().collect() } else { self.affected(inputs) };
        affected.extend(self.pending.iter().copied());
        if !affected.is_empty() {
            self.sequence = self.sequence.checked_add(1).ok_or("market graph revision exhausted")?;
            for node in &affected { self.revisions.insert(*node, self.sequence); }
            self.pending.clear();
        }
        Ok(affected)
    }
    pub fn revision(&self, node: Node) -> Option<u64> { self.revisions.get(&node).copied() }
    pub fn account_stage(code: u8) -> Result<Stage> {
        match code {
            0=>Ok(Runtime), 1=>Ok(Eligibility), 2=>Ok(Structure), 3=>Ok(Actor),
            4=>Ok(Policy), 5=>Ok(Discovery), 6=>Ok(QuoteSecond), 7=>Ok(QuoteFirst),
            _=>Err("invalid account dependency stage"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn node(market:u8, stage:Stage)->Node { Node{market,stage} }
    #[test]
    fn external_inputs_require_registered_epochs_contiguous_versions_and_exact_retries() {
        let mut plan=MarketPlan::compile();
        for (index,(input,root)) in [(Input::ActorEpoch,Actor),(Input::PolicyEpoch,Policy),
            (Input::FeeSchedule,Policy),(Input::RuntimeEpoch,Runtime),
            (Input::PriceMarks,Policy),(Input::Blockhash,Message)].into_iter().enumerate(){
            let epoch=[(index+1) as u8;32];
            assert!(plan.observe(input,3,epoch,1,[9;32]).is_err());
            plan.register_owner(input,3,epoch).unwrap();
            for (bad_epoch,version) in [([99;32],1),(epoch,0),(epoch,2)] {
                assert!(plan.observe(input,3,bad_epoch,version,[9;32]).is_err());
            }
            assert!(plan.advance([],false).unwrap().is_empty());
            assert!(plan.observe(input,3,epoch,1,[9;32]).unwrap());
            let changed=plan.advance([],false).unwrap();
            assert!(changed.contains(&node(3,root)) && changed.contains(&node(3,SignedExecution)));
            assert!(changed.iter().all(|n|n.market==3));
            assert!(!plan.observe(input,3,epoch,1,[9;32]).unwrap());
            assert!(!plan.observe(input,3,epoch,2,[9;32]).unwrap());
            assert!(plan.observe(input,3,epoch,1,[9;32]).is_err());
            assert!(plan.observe(input,3,epoch,2,[8;32]).is_err());
            assert!(plan.advance([],false).unwrap().is_empty());
        }
    }
    #[test]
    fn quote_updates_flow_back_through_repayment_without_redoing_discovery() {
        let mut g=MarketPlan::compile();
        let pool=[43;32];
        for m in [3,27] { g.bind(node(m,QuoteSecond),pool).unwrap(); }
        g.advance([],true).unwrap();
        let before=g.revision(node(1,SignedExecution));
        let discovery=g.revision(node(27,Discovery));
        let affected=g.advance([Input::Account(pool)],false).unwrap();
        let expected:BTreeSet<_>=[3,27].into_iter().flat_map(|m|
            [QuoteSecond,QuoteFirst,Economics,Message,SignedExecution].map(|s|node(m,s))).collect();
        assert_eq!(affected,expected);
        assert_eq!(before,g.revision(node(1,SignedExecution)));
        assert_eq!(discovery,g.revision(node(27,Discovery)));
        assert!(g.bind(node(1,QuoteSecond),pool).is_err());
    }
    #[test]
    fn fees_can_change_discovery_and_blockhash_only_invalidates_wire_stages() {
        let mut g=MarketPlan::compile();
        assert_eq!(g.advance([Input::Blockhash],false).unwrap().len(),20);
        for m in MARKETS {
            assert_eq!(g.revision(node(m,Policy)),Some(0));
            assert_eq!(g.revision(node(m,Message)),Some(1));
        }
        let fee=g.affected([Input::FeeSchedule]);
        for m in MARKETS {
            assert!(fee.contains(&node(m,Discovery)));
            assert!(!fee.contains(&node(m,Eligibility)));
        }
        assert!(g.advance([Input::Account([99;32])],false).unwrap().is_empty());
        assert_eq!(g.revision(node(3,Message)),Some(1));
    }
}
