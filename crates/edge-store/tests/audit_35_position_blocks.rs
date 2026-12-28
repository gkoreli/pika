//! Size limits of `.ppos` blocks: neither index writer exceeds the written limit, and oversized
//! blocks written by earlier releases stay readable per-document while corrupt ones are refused.
#![cfg(all(feature = "search", feature = "test-support", not(target_arch = "wasm32")))]

use edge_store::io::{NoopUploadIdSink, Objects};
use edge_store::mem_cap::{CapAlloc, assert_mem_cap_sync};
use edge_store::object_writer::{BufferedObjectWriter, SlabPool};
use edge_store::search::codec::{
    PposBlockLayout, StreamingTermPostingWriter, TermMeta, TermPostingWriter, decode_all_postings,
    decode_posting_block, decode_ppos_doc, decode_skip_table,
};
use edge_store::test_support::MemoryObjects;
use edge_store::{StoreError, StoreResult};
use tantivy_bitpacker::{BitPacker, compute_num_bits};

#[global_allocator]
static ALLOC: CapAlloc = CapAlloc::new();

const WRITTEN: usize = 262_144;
type Docs = Vec<(u32, Vec<u32>)>;

fn docs_of(counts: impl IntoIterator<Item = usize>) -> Docs {
    counts
        .into_iter()
        .enumerate()
        .map(|(i, n)| {
            let (first, step) = (i as u32 % 11, 1 + i as u32 % 3);
            (i as u32 * 2, (0..n as u32).map(|p| first + p * step).collect())
        })
        .collect()
}

async fn write_term(docs: &Docs) -> StoreResult<(Vec<u8>, Vec<u8>, TermMeta)> {
    let mut pix = b"pix".to_vec();
    let mut ppos = b"ppos!".to_vec();
    let whole = (|| {
        let mut pw = TermPostingWriter::begin(&mut pix, &mut ppos, docs.len() as u32)?;
        for (ord, positions) in docs {
            pw.push_doc(*ord, positions)?;
        }
        pw.finish()
    })();

    let objs = MemoryObjects::default();
    let pool = SlabPool::new(2);
    let sink = NoopUploadIdSink;
    let mut pix_w = BufferedObjectWriter::new("t.pix", &pool);
    let mut ppos_w = BufferedObjectWriter::new("t.ppos", &pool);
    pix_w.write_all(&objs, b"pix").await?;
    ppos_w.write_all(&objs, b"ppos!").await?;
    let (mut a, mut b, mut c) = (Vec::new(), Vec::new(), Vec::new());
    let streamed: StoreResult<TermMeta> = async {
        let mut pw = StreamingTermPostingWriter::begin(
            &mut a,
            &mut b,
            &mut c,
            pix_w.bytes_written(),
            ppos_w.bytes_written(),
        );
        for (ord, positions) in docs {
            pw.push_doc(&objs, &mut ppos_w, &sink, *ord, positions).await?;
        }
        Ok(pw.finish(&objs, &mut pix_w, &mut ppos_w, &sink).await?.unwrap())
    }
    .await;

    match (whole, streamed) {
        (Ok(tm), Ok(streamed_tm)) => {
            assert_eq!(tm, streamed_tm);
            pix_w.finish(&objs).await?;
            ppos_w.finish(&objs).await?;
            assert!(objs.get_all("t.pix").await? == pix);
            assert!(objs.get_all("t.ppos").await? == ppos);
            Ok((pix, ppos, tm))
        }
        (Err(whole), Err(streamed)) => {
            assert_eq!(whole.to_string(), streamed.to_string());
            Err(whole)
        }
        (whole, streamed) => panic!("writers disagree: {whole:?} and {streamed:?}"),
    }
}

fn check_term(pix: &[u8], ppos: &[u8], tm: &TermMeta, docs: &Docs) -> Vec<(usize, usize)> {
    let post = &pix[tm.post_range.start as usize..tm.post_range.end as usize];
    let term_ppos = &ppos[tm.ppos_range.start as usize..tm.ppos_range.end as usize];
    let (skips, base) = decode_skip_table(post).unwrap();
    let mut shape = Vec::new();
    let mut got: Docs = Vec::new();
    let mut expected_min = 0u32;
    for (i, skip) in skips.iter().enumerate() {
        let next = skips.get(i + 1);
        let post_end = next.map_or(post.len(), |s| base + s.post_block_rel_off as usize);
        let ppos_end = next.map_or(term_ppos.len(), |s| s.ppos_block_rel_off as usize);
        let blk = decode_posting_block(
            &post[base + skip.post_block_rel_off as usize..post_end],
            expected_min,
        )
        .unwrap();
        expected_min = skip.last_ord + 1;
        let bytes = &term_ppos[skip.ppos_block_rel_off as usize..ppos_end];
        let mut vals = 0usize;
        for (&ord, &tf) in blk.ords.iter().zip(&blk.tfs) {
            got.push((ord, decode_ppos_doc(bytes, vals, tf).unwrap()));
            vals += tf as usize;
        }
        assert!(blk.ords.len() <= 128 && vals <= WRITTEN);
        shape.push((blk.ords.len(), vals));
    }
    assert_eq!(got, *docs);
    let postings: Vec<(u32, u32)> = docs.iter().map(|(o, p)| (*o, p.len() as u32)).collect();
    assert_eq!(decode_all_postings(post).unwrap(), postings);
    shape
}

fn old_block(docs: &[(u32, Vec<u32>)]) -> Vec<u8> {
    let vals = || {
        docs.iter().flat_map(|(_, positions)| {
            let gaps = positions.windows(2).map(|w| u64::from(w[1] - w[0] - 1));
            std::iter::once(u64::from(positions[0])).chain(gaps)
        })
    };
    let mut bits = compute_num_bits(vals().max().unwrap());
    if bits == 0 && docs.iter().any(|(_, positions)| positions.len() > 1) {
        bits = 1;
    }
    let mut out = vec![bits];
    let mut packer = BitPacker::new();
    for val in vals() {
        packer.write(val, bits, &mut out).unwrap();
    }
    packer.close(&mut out).unwrap();
    out
}

#[tokio::test]
async fn audit_35_blocks_are_cut_at_the_limit_and_refuse_oversized_docs() {
    for (counts, expected) in [
        (vec![100_000, 100_000, 62_144], vec![(3, WRITTEN)]),
        (vec![100_000, 100_000, 62_145], vec![(2, 200_000), (1, 62_145)]),
        (vec![5, WRITTEN, 7], vec![(1, 5), (1, WRITTEN), (1, 7)]),
    ] {
        let docs = docs_of(counts);
        let (pix, ppos, tm) = write_term(&docs).await.unwrap();
        assert_eq!(check_term(&pix, &ppos, &tm, &docs), expected);
    }
    let err = write_term(&docs_of([WRITTEN + 1])).await.unwrap_err();
    assert!(matches!(err, StoreError::InvalidInput(_)), "{err:?}");
}

#[test]
fn audit_35_old_blocks_read_per_doc_and_corrupt_blocks_refuse_without_allocating() {
    let docs = docs_of([32_768; 128]);
    let tfs: Vec<u32> = docs.iter().map(|(_, p)| p.len() as u32).collect();
    let block = old_block(&docs);
    let layout = PposBlockLayout::new(&block[..1], &tfs, block.len() as u64).unwrap();
    for (i, (_, expected)) in docs.iter().enumerate() {
        let r = layout.doc_range(i).unwrap();
        assert_eq!(layout.decode_doc(i, &block[r.start as usize..r.end as usize]).unwrap(), *expected);
    }

    let mut over = vec![32_768u32; 128];
    over[127] += 1;
    assert_mem_cap_sync(4 * 1024, || {
        assert!(matches!(PposBlockLayout::new(&[1], &over, 1 << 20), Err(StoreError::InvalidInput(_))));
        assert!(matches!(PposBlockLayout::new(&[8], &[100, 100], 200), Err(StoreError::InvalidInput(_))));
        assert!(matches!(PposBlockLayout::new(&[0], &[1, 2], 1), Err(StoreError::InvalidInput(_))));
        assert!(matches!(PposBlockLayout::new(&[], &[1], 0), Err(StoreError::InvalidInput(_))));
    });
}
