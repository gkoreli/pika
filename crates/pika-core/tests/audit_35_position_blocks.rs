//! Documents that repeat one word: flushing, phrase search, and merging stay within the
//! per-block position limit, and truncated position blocks are refused.

mod common;

use std::collections::BTreeSet;

use common::{CoreHarness, make_search_doc, seed_session};
use pika_core::catalog::{IndexSegmentRow, insert_index_segment};
use pika_core::index_triplet_keys;
use pika_core::redact::RULES_VERSION;
use pika_core::search_index::SearchRequestParams;
use pika_core::search_index::codec::{
    PixReader, SplitInputDoc, decode_posting_block, decode_skip_table, write_split_triplet,
};
use pika_core::search_seam::{DocKey, SearchKind, add_search_docs};
use pika_core::traits::{Clock, IdGen, Meta, Objects};

const WRITTEN: u64 = 262_144;
const T0: i64 = 1_700_000_000_000;

fn full_text(seq: u32) -> String {
    "a ".repeat(32_764) + &format!("mark{seq:03}")
}

fn harness() -> CoreHarness {
    let h = CoreHarness::new();
    h.meta
        .tx(|tx| seed_session(tx, 1, "s1", Some("p"), Some("T"), None, T0, 1))
        .unwrap();
    h
}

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

async fn find_all(h: &CoreHarness, q: &str) -> BTreeSet<u32> {
    let mut found = BTreeSet::new();
    let mut cursor = None;
    loop {
        let page = h
            .search_entries(&SearchRequestParams {
                q: Some(q),
                limit: Some(50),
                cursor: cursor.as_deref(),
                ..Default::default()
            })
            .await;
        found.extend(page.items.iter().map(|hit| hit.key.seq));
        cursor = page.next_cursor;
        if cursor.is_none() {
            return found;
        }
    }
}

#[tokio::test]
async fn audit_35_full_documents_are_flushed_merged_and_phrase_searched() {
    let mut h = harness();
    h.cfg.flush_hot_bytes = 4 << 20;
    h.meta
        .tx(|tx| {
            let docs: Vec<_> = (0..140u32)
                .map(|seq| {
                    let at_ms = T0 + i64::from(seq) * 1_000;
                    make_search_doc(at_ms, 1, seq, 0, SearchKind::User, None, &full_text(seq))
                })
                .collect();
            add_search_docs(tx, &docs)
        })
        .unwrap();

    let mut ids = Vec::new();
    while let Some(seg) = h.flush_hot(true).await {
        let vals = block_vals(&h, &seg.id, b"a").await;
        assert!(vals.iter().all(|&n| n <= WRITTEN), "flushed blocks over limit: {vals:?}");
        ids.push(seg.id);
    }
    assert!(ids.len() >= 2);
    let expected: BTreeSet<u32> = (0..140).collect();
    assert_eq!(find_all(&h, "\"a a\"").await, expected);

    let merged = h.merge_segments(&ids).await.unwrap().unwrap();
    assert_eq!(merged.docs, 140);
    let vals = block_vals(&h, &merged.id, b"a").await;
    assert!(vals.iter().all(|&n| n <= WRITTEN), "merged blocks over limit: {vals:?}");
    assert_eq!(find_all(&h, "\"a a\"").await, expected);
    assert_eq!(find_all(&h, "\"a a mark139\"").await, BTreeSet::from([139]));
}

#[tokio::test]
async fn audit_35_truncated_position_block_is_refused() {
    let h = harness();
    let docs: Vec<_> = (0..2u32)
        .map(|seq| SplitInputDoc {
            key: DocKey { at_ms: T0 + i64::from(seq) * 1_000, sid: 1, seq, part: 0 },
            kind: SearchKind::Assistant,
            entry_id: None,
            rules_ver: RULES_VERSION,
            text: "a ".repeat(32_768),
        })
        .collect();
    let mut built = write_split_triplet(&h.codec, docs).unwrap();
    built.ppos_bytes.pop();
    let id = h.ids.next_ulid(h.clock.now_ms());
    let (pix_key, ppos_key, pdc_key) = index_triplet_keys(h.uid, &id);
    let [pix_bytes, ppos_bytes, pdc_bytes] =
        [&built.pix_bytes, &built.ppos_bytes, &built.pdc_bytes].map(|b| b.len() as u64);
    h.objs.insert(pix_key, built.pix_bytes);
    h.objs.insert(ppos_key, built.ppos_bytes);
    h.objs.insert(pdc_key, built.pdc_bytes);
    h.meta
        .tx(|tx| {
            insert_index_segment(
                tx,
                &IndexSegmentRow {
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
                },
            )
        })
        .unwrap();

    let phrase = SearchRequestParams { q: Some("\"a a\""), ..Default::default() };
    assert_eq!(h.search(&phrase).await.unwrap_err().http_status(), 503);
    assert_eq!(h.merge_segments(&[id]).await.unwrap_err().http_status(), 400);
}
