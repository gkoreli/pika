//! The C ABI. A call passes a path and a payload in memory from [`alloc`]; [`call`] takes both over, and leaves
//! its answer in one buffer that stays valid until the next call. A returned 0 means the answer is the result, 1
//! that it is an error message. After a trap, [`answer_ptr`] still holds the panic message.

use std::cell::RefCell;

use serde::Deserialize;
use typst::foundations::Datetime;

use crate::Engine;

thread_local! {
    static ENGINE: RefCell<Option<Engine>> = const { RefCell::new(None) };
    static ANSWER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn answer(bytes: Vec<u8>) {
    ANSWER.with(|slot| *slot.borrow_mut() = bytes);
}

#[unsafe(no_mangle)]
pub extern "C" fn init() {
    std::panic::set_hook(Box::new(|info| answer(info.to_string().into_bytes())));
    ENGINE.with(|slot| *slot.borrow_mut() = Some(Engine::new()));
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast()
}

#[unsafe(no_mangle)]
pub extern "C" fn answer_ptr() -> *const u8 {
    ANSWER.with(|slot| slot.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn answer_len() -> usize {
    ANSWER.with(|slot| slot.borrow().len())
}

#[derive(Deserialize)]
struct Today {
    year: i32,
    month: u8,
    day: u8,
}

#[derive(Deserialize)]
struct Click {
    page: usize,
    x: f64,
    y: f64,
}

#[derive(Deserialize)]
struct Range {
    start: usize,
    end: usize,
    limit: usize,
}

fn read<T: for<'a> Deserialize<'a>>(data: &[u8]) -> Result<T, String> {
    serde_json::from_slice(data).map_err(|error| error.to_string())
}

fn write<T: serde::Serialize>(value: &T) -> Result<Vec<u8>, String> {
    serde_json::to_vec(value).map_err(|error| error.to_string())
}

fn run(engine: &mut Engine, op: u32, path: &str, data: Vec<u8>) -> Result<Vec<u8>, String> {
    match op {
        1 => write(&engine.add_font(data)?),
        2 => write(&engine.set_source(path, String::from_utf8(data).map_err(|error| error.to_string())?)?),
        3 => write(&engine.set_file(path, data)?),
        4 => write(&engine.remove_file(path)?),
        5 => {
            let today: Today = read(&data)?;
            write(&engine.compile(path, Some((today.year, today.month, today.day)))?)
        }
        6 => Ok(engine.page_svg(read(&data)?)?.into_bytes()),
        7 => {
            let today: Today = read(&data)?;
            engine.pdf(Datetime::from_ymd_hms(today.year, today.month, today.day, 0, 0, 0))
        }
        8 => {
            let Click { page, x, y } = read(&data)?;
            write(&engine.click(page, x, y)?)
        }
        9 => {
            let Range { start, end, limit } = read(&data)?;
            write(&engine.locate(path, start, end, limit)?)
        }
        10 => write(&engine.outline(path)?),
        _ => Err(format!("unknown operation {op}")),
    }
}

/// # Safety
/// Both pointers come from [`alloc`] with exactly these lengths, and are not used afterwards.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn call(op: u32, path: *mut u8, path_len: usize, data: *mut u8, data_len: usize) -> u32 {
    let take = |ptr, len| unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut::<u8>(ptr, len)) }.into_vec();
    let (path, data) = (take(path, path_len), take(data, data_len));
    let result = match String::from_utf8(path) {
        Ok(path) => ENGINE.with(|slot| match slot.borrow_mut().as_mut() {
            Some(engine) => run(engine, op, &path, data),
            None => Err("init was not called".to_owned()),
        }),
        Err(error) => Err(error.to_string()),
    };
    let failed = u32::from(result.is_err());
    answer(result.unwrap_or_else(String::into_bytes));
    failed
}
