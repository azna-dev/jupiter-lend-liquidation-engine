
use super::{Engine, MAX_FRAME};
use std::cell::RefCell;

#[derive(Default)]
struct Actor {
    engine: Engine,
    input: Vec<u8>,
    output: Vec<u8>,
}

thread_local! { static ACTOR: RefCell<Actor> = RefCell::new(Actor::default()); }

#[no_mangle]
pub extern "C" fn input_buffer(len: usize) -> *mut u8 {
    if len > MAX_FRAME || len < 10 { return std::ptr::null_mut(); }
    ACTOR.with(|cell| {
        let mut actor = cell.borrow_mut();
        actor.input.resize(len, 0);
        actor.input.as_mut_ptr()
    })
}



#[no_mangle]
pub extern "C" fn execute() -> i32 {
    ACTOR.with(|cell| {
        let mut actor = cell.borrow_mut();
        let Actor { engine, input, output } = &mut *actor;
        let result = match input.get(1) {
            Some(0 | 3 | 5 | 7 | 8 | 9 | 12 | 14 | 15 | 23) => engine.request(input),
            _ => Err("operation outside actor compiler scope"),
        };
        match result {
            Ok(bytes) => { *output = bytes; output.len() as i32 }
            Err(reason) => { *output = reason.as_bytes().to_vec(); -(output.len() as i32) }
        }
    })
}

#[no_mangle]
pub extern "C" fn output_buffer() -> *const u8 {
    ACTOR.with(|cell| cell.borrow().output.as_ptr())
}
