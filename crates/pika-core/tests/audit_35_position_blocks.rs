//! Documents that repeat one word: phrase search and merges handle the splits written from them,
//! and splits of earlier releases whose position blocks exceed what is written today.

mod common;

use std::collections::{BTreeMap, BTreeSet};

use common::{CoreHarness, make_search_doc, old_split_triplet, seed_session};
use pika_core::catalog::{IndexSegmentRow, insert_index_segment, list_index_segments};
use pika_core::index_triplet_keys;
use pika_core::mem_cap::{CapAlloc, PERMIT_EDGE_SEARCH, measure_mem_cap};
use pika_core::redact::RULES_VERSION;
use pika_core::search_index::codec::{
    BuiltSplitTriplet, PixReader, SplitInputDoc, decode_posting_block, decode_skip_table,
    write_split_triplet,
};
use pika_core::search_index::{IndexSegmentInfo, SearchRequestParams};
use pika_core::search_seam::{DocKey, Retraction, SearchKind, add_search_docs, retract_search};
use pika_core::tokenizer::{parse_search_query, parsed_query_matches_text};
use pika_core::traits::{Clock, IdGen, Meta, Objects};

#[global_allocator]
static ALLOC: CapAlloc = CapAlloc::new();

/// Most positions of a written block, and most encoded bytes a reader requests at once.
const WRITTEN: u64 = 262_144;
const WINDOW: u64 = 1024 * 1024;
const T0: i64 = 1_700_000_000_000;

/// 64 KiB of one repeated letter that end with a word of their own.
fn full_text(seq: u32) -> String {
    let text = "a ".repeat(32_764) + &format!("mark{seq:03}");
    assert!(text.len() <= 64 * 1024);
    text
}

fn key(sid: u32, seq: u32) -> DocKey {
    DocKey { at_ms: T0 + i64::from(seq) * 1_000 + i64::from(sid), sid, seq, part: 0 }
}

fn input(key: DocKey, text: String) -> SplitInputDoc<SearchKind> {
    SplitInputDoc { key, kind: SearchKind::Assistant, entry_id: None, rules_ver: RULES_VERSION, text }
}

fn full_docs(sid: u32, seqs: impl IntoIterator<Item = u32>) -> Vec<SplitInputDoc<SearchKind>> {
    seqs.into_iter().map(|seq| input(key(sid, seq), full_text(seq))).collect()
}

fn harness(sids: u32) -> CoreHarness {
    let h = CoreHarness::new();
    h.meta
        .tx(|tx| {
            for sid in 1..=sids {
                seed_session(tx, sid, &format!("s{sid}"), Some("p"), Some("T"), None, T0, 1)?;
            }
            Ok(())
        })
        .unwrap();
    h
}

fn put_split(h: &CoreHarness, built: BuiltSplitTriplet) -> String {
    let id = h.ids.next_ulid(h.clock.now_ms());
    let (pix_key, ppos_key, pdc_key) = index_triplet_keys(h.uid, &id);
    let [pix_bytes, ppos_bytes, pdc_bytes] =
        [&built.pix_bytes, &built.ppos_bytes, &built.pdc_bytes].map(|b| b.len() as u64);
    h.objs.insert(pix_key, built.pix_bytes);
    h.objs.insert(ppos_key, built.ppos_bytes);
    h.objs.insert(pdc_key, built.pdc_bytes);
    let row = IndexSegmentRow {
        id: id.clone(),
        byte_size: pix_bytes + ppos_bytes + pdc_bytes,
        pix_bytes,
        ppos_bytes,
        pdc_bytes,
        min_key: built.min_key,
        max_key: built.max_key,
        docs: built.doc_count,
        tokens: built.total_tokens,
        sid_bitmap: built.sid_bitmap_bytes,
        rules_ver: built.min_rules_ver,
        built_gen: 0,
    };
    h.meta.tx(|tx| insert_index_segment(tx, &row)).unwrap();
    id
}

fn put_old(h: &CoreHarness, docs: Vec<SplitInputDoc<SearchKind>>) -> String {
    put_split(h, old_split_triplet(&h.codec, docs))
}

fn put_new(h: &CoreHarness, docs: Vec<SplitInputDoc<SearchKind>>) -> String {
    put_split(h, write_split_triplet(&h.codec, docs).unwrap())
}

/// The numbers of positions in the blocks of `term`.
async fn block_vals(h: &CoreHarness, id: &str, term: &[u8]) -> Vec<u64> {
    let (pix_key, _, _) = index_triplet_keys(h.uid, id);
    let pix = PixReader::open(&h.objs, &pix_key).await.unwrap();
    let tm = pix.lookup_term(&h.objs, term).await.unwrap().unwrap();
    let post = h.objs.get_range(&pix_key, tm.post_range.start, tm.post_range.end).await.unwrap();
    let (skips, base) = decode_skip_table(&post).unwrap();
    skips
        .iter()
        .map(|s| {
            let block = decode_posting_block(&post[base + s.post_block_rel_off as usize..], 0);
            block.unwrap().tfs.iter().map(|&tf| u64::from(tf)).sum()
        })
        .collect()
}

async fn assert_blocks_within_limit(h: &CoreHarness, id: &str) {
    let vals = block_vals(h, id, b"a").await;
    assert!(vals.iter().all(|&n| n <= WRITTEN), "blocks of {id}: {vals:?}");
}

/// `(sid, seq)` of every document that `q` finds, in all pages; none may come twice.
async fn find(h: &CoreHarness, q: &str) -> BTreeSet<(u32, u32)> {
    let mut found = BTreeSet::new();
    let mut cursor: Option<String> = None;
    loop {
        let page = h
            .search_entries(&SearchRequestParams {
                q: Some(q),
                limit: Some(40),
                cursor: cursor.as_deref(),
                ..Default::default()
            })
            .await;
        for hit in &page.items {
            assert!(found.insert((hit.key.sid, hit.key.seq)), "{:?} found twice", hit.key);
        }
        cursor = page.next_cursor;
        if cursor.is_none() {
            return found;
        }
    }
}

/// Every document of `live` is found by the repeated word, and by the place of its last word.
async fn assert_found(h: &CoreHarness, live: &BTreeSet<(u32, u32)>) {
    assert_eq!(find(h, "\"a a\"").await, *live);
    let seqs: BTreeSet<u32> = live.iter().map(|&(_, seq)| seq).collect();
    for seq in seqs.iter().step_by(37).chain(seqs.last()) {
        let with_seq = live.iter().filter(|(_, s)| s == seq).copied().collect();
        assert_eq!(find(h, &format!("\"a a mark{seq:03}\"")).await, with_seq);
        assert!(find(h, &format!("\"mark{seq:03} a\"")).await.is_empty());
    }
}

/// Merges `ids` and returns the result, after checking how the positions were requested.
async fn merge(h: &CoreHarness, ids: &[String]) -> IndexSegmentInfo {
    let encoded: u64 = ids
        .iter()
        .map(|id| h.objs.get_clone(&index_triplet_keys(h.uid, id).1).len() as u64)
        .sum();
    h.objs.clear_stats();
    let merged = h.merge_segments(ids).await.unwrap().unwrap();
    let gets = h.objs.range_gets_ending(".ppos");
    assert!(gets.iter().all(|(_, s, e)| e - s <= WINDOW), "{gets:?}");
    // A request ends at most one document of 64 KiB before the next one starts.
    let most = encoded / (WINDOW - 64 * 1024) + ids.len() as u64;
    assert!(gets.len() as u64 <= most, "{} requests for {encoded} bytes", gets.len());
    let left = h.meta.read(list_index_segments).unwrap();
    assert!(left.iter().all(|s| !ids.contains(&s.id)));
    assert_blocks_within_limit(h, &merged.id).await;
    merged
}

fn set(sid: u32, seqs: impl IntoIterator<Item = u32>) -> BTreeSet<(u32, u32)> {
    seqs.into_iter().map(|seq| (sid, seq)).collect()
}

#[tokio::test]
async fn audit_35_the_old_encoder_writes_the_splits_of_small_documents() {
    let docs = || {
        (0..300u32).map(|i| {
            let run = "echo ".repeat((i * i % 23) as usize);
            input(key(1, i), format!("common word{} {run}common", i % 40))
        })
    };
    let h = harness(1);
    let old = old_split_triplet(&h.codec, docs().collect());
    let new = write_split_triplet(&h.codec, docs().collect()).unwrap();
    assert!(old.pix_bytes == new.pix_bytes && old.ppos_bytes == new.ppos_bytes);
    assert!(old.pdc_bytes == new.pdc_bytes);
}

async fn flush_search_merge_search(n: u32, flush_bytes: usize) {
    let mut h = harness(1);
    h.cfg.flush_hot_bytes = flush_bytes;
    h.meta
        .tx(|tx| {
            let docs: Vec<_> = (0..n)
                .map(|seq| {
                    let at_ms = key(1, seq).at_ms;
                    make_search_doc(at_ms, 1, seq, 0, SearchKind::User, None, &full_text(seq))
                })
                .collect();
            add_search_docs(tx, &docs)
        })
        .unwrap();
    let mut ids = Vec::new();
    while let Some(seg) = h.flush_hot(true).await {
        assert_blocks_within_limit(&h, &seg.id).await;
        ids.push(seg.id);
    }
    let all = set(1, 0..n);
    assert_found(&h, &all).await;
    let merged = merge(&h, &ids).await;
    assert_eq!(merged.docs, n);
    assert_found(&h, &all).await;
}

#[tokio::test]
async fn audit_35_128_full_documents_are_flushed_merged_and_found() {
    flush_search_merge_search(128, 64 << 20).await;
}

#[tokio::test]
async fn audit_35_300_full_documents_are_flushed_merged_and_found() {
    flush_search_merge_search(300, 4 << 20).await;
}

#[tokio::test]
async fn audit_35_an_old_split_is_found_and_merged_alone() {
    let h = harness(1);
    let id = put_old(&h, full_docs(1, 0..200));
    assert_eq!(block_vals(&h, &id, b"a").await, [128 * 32_764, 72 * 32_764]);
    let all = set(1, 0..200);
    assert_found(&h, &all).await;
    assert_eq!(merge(&h, &[id]).await.docs, 200);
    assert_found(&h, &all).await;
}

#[tokio::test]
async fn audit_35_an_old_split_is_found_and_merged_among_new_ones() {
    let h = harness(3);
    // The documents of the three sessions alternate in the merged split.
    let ids = [
        put_new(&h, full_docs(1, 0..40)),
        put_old(&h, full_docs(2, 0..130)),
        put_new(&h, full_docs(3, 20..60)),
    ];
    let all = &(&set(1, 0..40) | &set(2, 0..130)) | &set(3, 20..60);
    assert_found(&h, &all).await;
    assert_eq!(merge(&h, &ids).await.docs, 210);
    assert_found(&h, &all).await;
}

#[tokio::test]
async fn audit_35_dead_documents_inside_an_old_block_are_passed_over() {
    let h = harness(2);
    let mut docs = full_docs(1, 0..100);
    docs.extend(full_docs(2, 50..90));
    let id = put_old(&h, docs);
    let dead_docs = [40u32, 41, 42, 43, 60, 99];
    h.meta
        .tx(|tx| {
            // The oldest documents of session 1, single ones, and most of session 2.
            retract_search(tx, Retraction::UpTo { sid: 1, seq: 9 }, T0)?;
            retract_search(tx, Retraction::UpTo { sid: 2, seq: 84 }, T0)?;
            for seq in dead_docs {
                retract_search(tx, Retraction::Doc { sid: 1, seq, part: 0 }, T0)?;
            }
            Ok(())
        })
        .unwrap();
    let live: BTreeSet<_> = &set(1, 10..100) - &set(1, dead_docs);
    let live = &live | &set(2, 85..90);
    assert_found(&h, &live).await;
    assert_eq!(merge(&h, &[id]).await.docs as usize, live.len());
    assert_found(&h, &live).await;
}

#[tokio::test]
async fn audit_35_a_key_in_two_inputs_is_kept_once() {
    let h = harness(1);
    let old = put_old(&h, full_docs(1, 0..140));
    // The newer split holds 40 of the documents again, with another text, and 10 more.
    let newer = (100..150).map(|seq| input(key(1, seq), format!("b {}", full_text(seq))));
    let newer = put_new(&h, newer.collect());
    assert_eq!(merge(&h, &[old, newer]).await.docs, 150);
    assert_found(&h, &set(1, 0..150)).await;
    assert_eq!(find(&h, "\"b a\"").await, set(1, 100..150));
}

/// Runs a phrase search over one split and returns the requests for its positions.
async fn ppos_requests(h: &CoreHarness, all: u32) -> Vec<(u64, u64)> {
    h.objs.clear_stats();
    // Grouping by session looks at every match in one pass.
    let page = h
        .search_sessions(&SearchRequestParams {
            q: Some("\"a mark*\""),
            group: Some("session"),
            ..Default::default()
        })
        .await;
    assert_eq!(page.items[0].matches, i64::from(all));
    h.objs.range_gets_ending(".ppos").into_iter().map(|(_, s, e)| (s, e)).collect()
}

#[tokio::test]
async fn audit_35_phrase_search_requests_blocks_once_and_long_ones_in_windows() {
    // `a` takes 16 bits a position, since it follows on a gap of 40,000 words once in a document.
    let texts = |n: u32| {
        (0..n).map(|seq| input(key(1, seq), "c ".repeat(40_000) + &"a ".repeat(20_000) + "mark"))
    };
    let h = harness(1);
    let id = put_new(&h, texts(30).collect());
    let blocks = block_vals(&h, &id, b"a").await.len();
    assert_eq!(blocks, 3);
    // One request for each block of `a`, and one for the only block of `mark`.
    let gets = ppos_requests(&h, 30).await;
    assert_eq!(gets.len(), blocks + 1, "{gets:?}");
    assert_eq!(gets.iter().collect::<BTreeSet<_>>().len(), gets.len());

    let h = harness(1);
    let id = put_old(&h, texts(100).collect());
    assert_eq!(block_vals(&h, &id, b"a").await, [2_000_000]);
    let gets = ppos_requests(&h, 100).await;
    // 4 MB in windows of 1 MiB that move on by at least 1 MiB less a document of 40,000 bytes.
    assert!(gets.iter().all(|(s, e)| e - s <= WINDOW), "{gets:?}");
    assert!(gets.len() <= 5 + 1, "{gets:?}");
    let of_a: Vec<_> = gets.iter().filter(|(s, e)| e - s > 1_000).collect();
    assert!(of_a.windows(2).all(|w| w[0].0 < w[1].0), "{gets:?}");
}

#[tokio::test]
async fn audit_35_corrupt_position_blocks_are_refused() {
    let phrase = SearchRequestParams { q: Some("\"a a\""), ..Default::default() };

    // One position more than any release could write.
    let h = harness(1);
    let docs = (0..128).map(|seq| input(key(1, seq), "a ".repeat(32_768 + usize::from(seq == 0))));
    let id = put_old(&h, docs.collect());
    assert_eq!(block_vals(&h, &id, b"a").await, [4_194_305]);
    assert_eq!(h.search(&phrase).await.unwrap_err().http_status(), 503);
    assert_eq!(h.merge_segments(&[id]).await.unwrap_err().http_status(), 400);

    // The positions end before the block does, for a short and for a long block.
    for n in [2, 128] {
        let h = harness(1);
        let docs = (0..n).map(|seq| input(key(1, seq), "a ".repeat(32_768)));
        let mut built = old_split_triplet(&h.codec, docs.collect());
        built.ppos_bytes.pop();
        let id = put_split(&h, built);
        assert_eq!(h.search(&phrase).await.unwrap_err().http_status(), 503);
        assert_eq!(h.merge_segments(&[id]).await.unwrap_err().http_status(), 400);
    }
}

/// A small deterministic generator (xorshift64*).
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u32) -> u32 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        (self.0.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 33) as u32 % n
    }
}

/// Texts of every size: full ones of one or two words, a single word, no word, and short ones.
fn random_text(rng: &mut Rng) -> String {
    match rng.below(8) {
        0..=2 => "a ".repeat(32_768 - rng.below(3) as usize),
        3 => {
            let b = rng.below(30_000) as usize;
            "b ".repeat(b) + &"a ".repeat(32_768 - b)
        }
        4 => "z".to_owned(),
        5 => "--".to_owned(),
        _ => (0..1 + rng.below(40))
            .map(|_| ["a", "b", "c", "z", "echo", "\u{54c8}\u{54c8}\u{54c8}"][rng.below(6) as usize])
            .collect::<Vec<_>>()
            .join(" "),
    }
}

async fn assert_searched(h: &CoreHarness, live: &BTreeMap<(u32, u32), String>) {
    for q in ["\"a a\"", "\"b a\"", "\"a b\"", "\"a a a c\"", "\"z a\" \"a a\"", "\"\u{54c8}\u{54c8}\u{54c8}\"", "z"] {
        let parsed = parse_search_query(q, false).unwrap();
        let expected: BTreeSet<_> = live
            .iter()
            .filter(|(_, text)| parsed_query_matches_text(&parsed, text))
            .map(|(&key, _)| key)
            .collect();
        assert_eq!(find(h, q).await, expected, "{q}");
    }
}

#[tokio::test]
async fn audit_35_a_merge_equals_a_direct_write_of_the_live_documents() {
    for seed in 1..=2u64 {
        let mut rng = Rng(seed * 7_919);
        let h = harness(3);
        let mut live = BTreeMap::new();
        let mut ids = Vec::new();
        let inputs = 2 + rng.below(3);
        for i in 0..inputs {
            let mut docs = BTreeMap::new();
            // The first input always has a full block of the old encoder.
            let n = if i == 0 { 150 } else { 10 + rng.below(70) };
            for _ in 0..n {
                let doc = (1 + rng.below(3), rng.below(400));
                // A key that an earlier input holds comes back with the same text.
                let text = live.entry(doc).or_insert_with(|| random_text(&mut rng)).clone();
                docs.insert(doc, text);
            }
            let docs = docs.into_iter().map(|((sid, seq), text)| input(key(sid, seq), text));
            let id = if i == 0 || rng.below(2) == 0 {
                put_old(&h, docs.collect())
            } else {
                put_new(&h, docs.collect())
            };
            if i == 0 {
                assert!(block_vals(&h, &id, b"a").await[0] > 1_048_576);
            }
            ids.push(id);
        }
        let dead: Vec<(u32, u32)> = live.keys().copied().filter(|_| rng.below(5) == 0).collect();
        h.meta
            .tx(|tx| {
                for &(sid, seq) in &dead {
                    retract_search(tx, Retraction::Doc { sid, seq, part: 0 }, T0)?;
                }
                Ok(())
            })
            .unwrap();
        live.retain(|doc, _| !dead.contains(doc));

        assert_searched(&h, &live).await;
        let merged = merge(&h, &ids).await;
        assert_searched(&h, &live).await;

        let docs = live.iter().map(|(&(sid, seq), text)| input(key(sid, seq), text.clone()));
        let direct = write_split_triplet(&h.codec, docs.collect()).unwrap();
        let (pix_key, ppos_key, _) = index_triplet_keys(h.uid, &merged.id);
        assert_eq!(merged.docs, direct.doc_count);
        assert!(h.objs.get_clone(&ppos_key) == direct.ppos_bytes, "seed {seed}: .ppos differs");
        assert!(h.objs.get_clone(&pix_key) == direct.pix_bytes, "seed {seed}: .pix differs");
    }
}

#[tokio::test]
async fn audit_35_search_does_not_depend_on_the_encoding() {
    let mut rng = Rng(4_711);
    let texts: Vec<String> = (0..300).map(|_| random_text(&mut rng)).collect();
    let docs = || (0u32..).zip(&texts).map(|(i, t)| input(key(1 + i % 3, i), t.clone())).collect();
    let (old, new) = (harness(3), harness(3));
    let old_id = put_old(&old, docs());
    let new_id = put_new(&new, docs());
    assert!(block_vals(&old, &old_id, b"a").await.iter().any(|&n| n > 1_048_576));
    assert_blocks_within_limit(&new, &new_id).await;
    for q in ["\"a a\"", "\"b a\" echo", "\"a a a c\"", "\"a a ech"] {
        for (sort, group) in [("newest", "entry"), ("relevance", "entry"), ("relevance", "session")] {
            let params = SearchRequestParams {
                q: Some(q),
                sort: Some(sort),
                group: Some(group),
                limit: Some(50),
                ..Default::default()
            };
            let found = old.search(&params).await.unwrap();
            assert_eq!(found, new.search(&params).await.unwrap(), "{q} {sort} {group}");
        }
    }
}

#[tokio::test]
async fn audit_35_the_positions_of_dead_documents_are_not_read() {
    let h = harness(1);
    // 15 bits for each position: 128 documents take 7.8 MB in one block.
    let docs = (0..128).map(|seq| {
        let b = if seq == 0 { 32_000 } else { 0 };
        input(key(1, seq), "b ".repeat(b) + &"a ".repeat(32_768 - b))
    });
    let id = put_old(&h, docs.collect());
    assert_eq!(block_vals(&h, &id, b"a").await, [127 * 32_768 + 768]);
    h.meta
        .tx(|tx| {
            for seq in 10..118 {
                retract_search(tx, Retraction::Doc { sid: 1, seq, part: 0 }, T0)?;
            }
            Ok(())
        })
        .unwrap();
    let ppos = h.objs.get_clone(&index_triplet_keys(h.uid, &id).1).len() as u64;
    assert!(ppos > 7_800_000, "{ppos}");
    let merged = merge(&h, &[id]).await;
    let read: u64 = h
        .objs
        .range_gets_ending(".ppos")
        .iter()
        .map(|(_, s, e)| e - s)
        .sum();
    assert_eq!(merged.docs, 20);
    // The live documents at both ends take 1.2 MB, and each request reads up to 1 MiB ahead.
    assert!(read <= 3 * WINDOW, "{read} of {ppos} bytes read");
    assert_eq!(find(&h, "\"a a\"").await, &set(1, 0..10) | &set(1, 118..128));
}

/// Each word of a phrase reads positions of its own; all of them share the permit of the search.
#[tokio::test]
async fn audit_35_a_long_phrase_over_an_old_block_stays_within_the_search_permit() {
    let h = harness(1);
    // `a` follows on 32,000 other words in one document, so its positions take 15 bits each.
    let docs = (0..128).map(|seq| {
        let b = if seq == 77 { 32_000 } else { 0 };
        let text = "b ".repeat(b) + &"a ".repeat(32_768 - b);
        assert!(text.len() <= 64 * 1024);
        input(key(1, seq), text)
    });
    let id = put_old(&h, docs.collect());
    assert_eq!(block_vals(&h, &id, b"a").await, [127 * 32_768 + 768]);

    // One page of the newest match: only the first documents of the block are looked at.
    let mut peaks = Vec::new();
    for words in [2usize, 8, 16] {
        let q = format!("\"{}\"", vec!["a"; words].join(" "));
        let params = SearchRequestParams { q: Some(&q), limit: Some(1), ..Default::default() };
        let (page, peak) = measure_mem_cap(h.search_entries(&params)).await;
        assert_eq!(page.items[0].seq, 127, "{words} words");
        peaks.push((words, peak));
    }
    assert!(
        peaks.iter().all(|&(_, peak)| peak <= PERMIT_EDGE_SEARCH),
        "(words, peak bytes) over a permit of {PERMIT_EDGE_SEARCH}: {peaks:?}"
    );
}

/// The words of a long phrase get less than a window each; all documents are found all the same.
#[tokio::test]
async fn audit_35_phrases_of_any_length_share_the_search_permit() {
    let h = harness(1);
    // 15 bits for each position, and every tenth document ends the run of `a` in its middle.
    let docs = (0..128).map(|seq| {
        let text = match seq {
            77 => "b ".repeat(32_000) + &"a ".repeat(768),
            _ if seq % 10 == 0 => ("a ".repeat(11) + "b ").repeat(2_700),
            _ if seq % 10 == 1 || seq == 127 => "a ".repeat(32_768),
            _ => "a ".repeat(4_000),
        };
        input(key(1, seq), text)
    });
    let id = put_old(&h, docs.collect());
    assert!(block_vals(&h, &id, b"a").await[0] > 1_048_576);

    for (words, found) in [(11, 128), (12, 128 - 13), (24, 128 - 13)] {
        let q = format!("\"{}\"", vec!["a"; words].join(" "));
        let params =
            SearchRequestParams { q: Some(&q), group: Some("session"), ..Default::default() };
        h.objs.clear_stats();
        let (page, peak) = measure_mem_cap(h.search_sessions(&params)).await;
        assert_eq!(page.items[0].matches, found, "{words} words");
        assert!(peak <= PERMIT_EDGE_SEARCH, "{words} words: {peak} B");
        let gets = h.objs.range_gets_ending(".ppos");
        assert!(gets.iter().all(|(_, s, e)| e - s <= WINDOW), "{gets:?}");
    }

    // More words than windows of one document fit into the permit.
    let q = format!("\"{}\"", vec!["a"; 300].join(" "));
    let params = SearchRequestParams { q: Some(&q), limit: Some(1), ..Default::default() };
    let (page, peak) = measure_mem_cap(h.search_entries(&params)).await;
    assert_eq!(page.items[0].seq, 127);
    assert!(peak <= PERMIT_EDGE_SEARCH, "300 words: {peak} B");
}
