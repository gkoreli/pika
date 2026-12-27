//! Size limits of `.ppos` blocks: neither index writer exceeds the written limit, the previous
//! release reads what they write, and blocks that earlier releases made larger stay readable.
#![cfg(all(feature = "search", feature = "test-support", not(target_arch = "wasm32")))]

use edge_store::io::{NoopUploadIdSink, Objects};
use edge_store::mem_cap::{CapAlloc, assert_mem_cap_sync};
use edge_store::object_writer::{BufferedObjectWriter, SlabPool};
use edge_store::search::codec::{
    DocKey, PixReader, PposBlockLayout, SplitInputDoc, StreamingTermPostingWriter, TermMeta,
    TermPostingWriter, decode_all_postings, decode_posting_block, decode_ppos_doc,
    decode_skip_table, stream_write_split_triplet, write_split_triplet,
};
use edge_store::test_support::{MemoryObjects, MockZstd};
use edge_store::{StoreError, StoreResult};
use tantivy_bitpacker::{BitPacker, compute_num_bits};

#[global_allocator]
static ALLOC: CapAlloc = CapAlloc::new();

/// Most positions a written block may hold.
const WRITTEN: usize = 262_144;

type Docs = Vec<(u32, Vec<u32>)>;

/// The decoders of release 0.9.1, copied verbatim with their limit.
mod v091 {
    use edge_store::search::codec::{PostingBlock, SKIP_ENTRY_BYTES, SkipEntry, TermMeta};
    use edge_store::{StoreError, StoreResult};
    use tantivy_bitpacker::BitUnpacker;

    const MAX_PPOS_BLOCK_VALS: usize = 1_048_576;

    fn decode_skip_table(term_post_bytes: &[u8]) -> StoreResult<(Vec<SkipEntry>, usize)> {
        if term_post_bytes.len() < 4 {
            return Err(StoreError::InvalidInput("truncated posting skip_count".into()));
        }
        let skip_count = u32::from_le_bytes(term_post_bytes[0..4].try_into().unwrap()) as usize;
        let table_end = 4usize
            .checked_add(
                skip_count
                    .checked_mul(SKIP_ENTRY_BYTES)
                    .ok_or_else(|| StoreError::InvalidInput("skip table overflow".into()))?,
            )
            .ok_or_else(|| StoreError::InvalidInput("skip table overflow".into()))?;
        if term_post_bytes.len() < table_end {
            return Err(StoreError::InvalidInput("truncated posting skip table".into()));
        }
        let mut skips = Vec::with_capacity(skip_count.min(term_post_bytes.len() / SKIP_ENTRY_BYTES));
        for i in 0..skip_count {
            let off = 4 + i * SKIP_ENTRY_BYTES;
            skips.push(SkipEntry {
                last_ord: u32::from_le_bytes(term_post_bytes[off..off + 4].try_into().unwrap()),
                post_block_rel_off: u32::from_le_bytes(
                    term_post_bytes[off + 4..off + 8].try_into().unwrap(),
                ),
                ppos_block_rel_off: u64::from_le_bytes(
                    term_post_bytes[off + 8..off + 16].try_into().unwrap(),
                ),
            });
        }
        Ok((skips, table_end))
    }

    fn decode_posting_block(block_bytes: &[u8], expected_min_ord: u32) -> StoreResult<PostingBlock> {
        if block_bytes.len() < 3 {
            return Err(StoreError::InvalidInput("truncated posting block header".into()));
        }
        let count = usize::from(block_bytes[0]) + 1;
        let ord_bits = block_bytes[1];
        let tf_bits = block_bytes[2];
        if (ord_bits > 56 && ord_bits != 64) || (tf_bits > 56 && tf_bits != 64) {
            return Err(StoreError::InvalidInput("invalid bitpacker width in posting block".into()));
        }
        let ord_bytes_len = (count * usize::from(ord_bits)).div_ceil(8);
        let tf_bytes_len = (count * usize::from(tf_bits)).div_ceil(8);
        let total_need = 3 + ord_bytes_len + tf_bytes_len;
        if block_bytes.len() < total_need {
            return Err(StoreError::InvalidInput("truncated posting block payload".into()));
        }
        let ord_slice = &block_bytes[3..3 + ord_bytes_len];
        let tf_slice = &block_bytes[3 + ord_bytes_len..total_need];

        let ord_unpacker = BitUnpacker::new(ord_bits);
        let tf_unpacker = BitUnpacker::new(tf_bits);

        let mut ords = Vec::with_capacity(count);
        let mut tfs = Vec::with_capacity(count);
        let mut prev_expected = expected_min_ord;
        for i in 0..count {
            let delta = u32::try_from(ord_unpacker.get(i as u32, ord_slice))?;
            let ord = prev_expected
                .checked_add(delta)
                .ok_or_else(|| StoreError::InvalidInput("posting ord overflow".into()))?;
            ords.push(ord);
            if i + 1 < count {
                prev_expected = ord
                    .checked_add(1)
                    .ok_or_else(|| StoreError::InvalidInput("posting ord overflow".into()))?;
            }

            let tf_m1 = u32::try_from(tf_unpacker.get(i as u32, tf_slice))?;
            tfs.push(tf_m1.saturating_add(1));
        }
        Ok(PostingBlock { ords, tfs })
    }

    fn parse_ppos_header(ppos_block_bytes: &[u8]) -> StoreResult<(u8, &[u8])> {
        let Some((&pos_bits, data)) = ppos_block_bytes.split_first() else {
            return Err(StoreError::InvalidInput("empty ppos block".into()));
        };
        if pos_bits > 56 && pos_bits != 64 {
            return Err(StoreError::InvalidInput("invalid ppos bit width".into()));
        }
        Ok((pos_bits, data))
    }

    fn unpack_ppos_run(
        unpacker: &BitUnpacker,
        data: &[u8],
        val_start: u32,
        tf: usize,
    ) -> StoreResult<Vec<u32>> {
        let mut raw_vals = vec![0u64; tf];
        unpacker.get_range(val_start, data, &mut raw_vals);
        let mut positions = Vec::with_capacity(tf);
        let mut prev = None::<u32>;
        for v in raw_vals {
            let delta = u32::try_from(v)?;
            let pos = match prev {
                None => delta,
                Some(p) => p
                    .checked_add(delta)
                    .and_then(|x| x.checked_add(1))
                    .ok_or_else(|| StoreError::InvalidInput("ppos delta overflow".into()))?,
            };
            positions.push(pos);
            prev = Some(pos);
        }
        Ok(positions)
    }

    pub fn decode_ppos_block(ppos_block_bytes: &[u8], tfs: &[u32]) -> StoreResult<Vec<Vec<u32>>> {
        let (pos_bits, data) = parse_ppos_header(ppos_block_bytes)?;
        let mut total_vals = 0u64;
        for &t in tfs {
            if pos_bits == 0 && t > 1 {
                return Err(StoreError::InvalidInput("invalid ppos bit width 0 for tf > 1".into()));
            }
            total_vals = total_vals
                .checked_add(u64::from(t))
                .ok_or_else(|| StoreError::InvalidInput("ppos total tf overflow".into()))?;
        }
        if total_vals > MAX_PPOS_BLOCK_VALS as u64 || (pos_bits == 0 && total_vals > 256) {
            return Err(StoreError::InvalidInput("ppos block total_vals exceeds limit".into()));
        }
        let end_bit = total_vals
            .checked_mul(u64::from(pos_bits))
            .ok_or_else(|| StoreError::InvalidInput("ppos bit length overflow".into()))?;
        if end_bit.div_ceil(8) > data.len() as u64 {
            return Err(StoreError::InvalidInput("truncated ppos block data".into()));
        }
        let unpacker = BitUnpacker::new(pos_bits);
        let mut out = Vec::with_capacity(tfs.len());
        let mut idx = 0usize;
        for &tf in tfs {
            let idx_u32 = u32::try_from(idx)
                .map_err(|_| StoreError::InvalidInput("ppos index overflows u32".into()))?;
            let tf_usize = usize::try_from(tf)
                .map_err(|_| StoreError::InvalidInput("ppos tf overflows usize".into()))?;
            idx = idx
                .checked_add(tf_usize)
                .ok_or_else(|| StoreError::InvalidInput("ppos index overflow".into()))?;
            out.push(unpack_ppos_run(&unpacker, data, idx_u32, tf_usize)?);
        }
        Ok(out)
    }

    /// Reads a term block by block, by the stored numbers of blocks and documents.
    pub fn read_term(pix: &[u8], ppos: &[u8], tm: &TermMeta) -> StoreResult<super::Docs> {
        let post = &pix[tm.post_range.start as usize..tm.post_range.end as usize];
        let ppos = &ppos[tm.ppos_range.start as usize..tm.ppos_range.end as usize];
        let (skips, base) = decode_skip_table(post)?;
        let mut out = Vec::new();
        let mut expected_min = 0u32;
        for (i, skip) in skips.iter().enumerate() {
            let next = skips.get(i + 1);
            let post_end = next.map_or(post.len(), |s| base + s.post_block_rel_off as usize);
            let ppos_end = next.map_or(ppos.len(), |s| s.ppos_block_rel_off as usize);
            let blk = decode_posting_block(
                &post[base + skip.post_block_rel_off as usize..post_end],
                expected_min,
            )?;
            let positions =
                decode_ppos_block(&ppos[skip.ppos_block_rel_off as usize..ppos_end], &blk.tfs)?;
            out.extend(blk.ords.into_iter().zip(positions));
            expected_min = skip.last_ord + 1;
        }
        Ok(out)
    }
}

/// `(documents, positions)` of every block, after checking that both limits hold and that this
/// release and the previous one read exactly `docs`.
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
        assert_eq!(blk.ords.last(), Some(&skip.last_ord));
        expected_min = skip.last_ord + 1;
        let bytes = &term_ppos[skip.ppos_block_rel_off as usize..ppos_end];
        let mut vals = 0usize;
        for (&ord, &tf) in blk.ords.iter().zip(&blk.tfs) {
            got.push((ord, decode_ppos_doc(bytes, vals, tf).unwrap()));
            vals += tf as usize;
        }
        assert!(blk.ords.len() <= 128, "block {i} holds {} documents", blk.ords.len());
        assert!(vals <= WRITTEN, "block {i} holds {vals} positions");
        shape.push((blk.ords.len(), vals));
    }
    assert!(got == *docs, "documents read back differ from those written");
    let postings: Vec<(u32, u32)> = docs.iter().map(|(o, p)| (*o, p.len() as u32)).collect();
    assert_eq!(decode_all_postings(post).unwrap(), postings);
    assert_eq!(tm.df as usize, docs.len());
    assert_eq!(tm.total_tf, docs.iter().map(|(_, p)| p.len() as u64).sum::<u64>());
    assert!(
        v091::read_term(pix, ppos, tm).unwrap() == *docs,
        "the previous release reads different documents"
    );
    shape
}

/// Writes one term with both writers and returns the bytes, which have to be the same.
async fn write_term(docs: &Docs) -> StoreResult<(Vec<u8>, Vec<u8>, TermMeta)> {
    // Terms do not start at offset 0 in a split.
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
            assert!(objs.get_all("t.pix").await? == pix, "writers differ in .pix");
            assert!(objs.get_all("t.ppos").await? == ppos, "writers differ in .ppos");
            Ok((pix, ppos, tm))
        }
        (Err(whole), Err(streamed)) => {
            assert_eq!(whole.to_string(), streamed.to_string());
            Err(whole)
        }
        (whole, streamed) => panic!("writers disagree: {whole:?} and {streamed:?}"),
    }
}

/// Documents with the given numbers of positions; no two neighbours have the same positions.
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

async fn shape_of(counts: impl IntoIterator<Item = usize>) -> Vec<(usize, usize)> {
    let docs = docs_of(counts);
    let (pix, ppos, tm) = write_term(&docs).await.unwrap();
    check_term(&pix, &ppos, &tm, &docs)
}

fn split_docs(texts: impl IntoIterator<Item = String>) -> Vec<SplitInputDoc<u8>> {
    texts
        .into_iter()
        .enumerate()
        .map(|(i, text)| SplitInputDoc {
            // Documents are ordered by descending key.
            key: DocKey { at_ms: 1_000_000 - i as i64, sid: 1, seq: i as u32, part: 0 },
            kind: 1,
            entry_id: None,
            rules_ver: 1,
            text,
        })
        .collect()
}

/// The `.pix` and `.ppos` of `texts` from `write_split_triplet` and `stream_write_split_triplet`.
async fn write_splits(texts: &[String]) -> [(Vec<u8>, Vec<u8>); 2] {
    let built = write_split_triplet(&MockZstd, split_docs(texts.iter().cloned())).unwrap();
    let objs = MemoryObjects::default();
    let streamed = stream_write_split_triplet::<_, _, StoreError, _>(
        &objs,
        &MockZstd,
        &SlabPool::new(2),
        "s.pix".into(),
        "s.ppos".into(),
        "s.pdc".into(),
        &NoopUploadIdSink,
        split_docs(texts.iter().cloned()),
    )
    .await
    .unwrap();
    let pix = objs.get_all("s.pix").await.unwrap();
    let ppos = objs.get_all("s.ppos").await.unwrap();
    assert_eq!((streamed.pix_bytes, streamed.ppos_bytes), (pix.len() as u64, ppos.len() as u64));
    [(built.pix_bytes, built.ppos_bytes), (pix, ppos)]
}

async fn term_meta(pix: &[u8], term: &[u8]) -> TermMeta {
    let objs = MemoryObjects::default();
    objs.put("s.pix", pix.to_vec()).await.unwrap();
    let reader = PixReader::open(&objs, "s.pix").await.unwrap();
    reader.lookup_term(&objs, term).await.unwrap().unwrap()
}

#[tokio::test]
async fn audit_35_full_documents_make_no_oversized_block() {
    const TF: usize = 32_768;
    let texts: Vec<String> = (0..128).map(|i| "b ".repeat(i % 7) + &"a ".repeat(TF)).collect();
    let docs: Docs = (0..128u32)
        .map(|i| (i, (i % 7..i % 7 + TF as u32).collect()))
        .collect();
    for (pix, ppos) in write_splits(&texts).await {
        let tm = term_meta(&pix, b"a").await;
        assert_eq!(check_term(&pix, &ppos, &tm, &docs), vec![(8, WRITTEN); 16]);
    }
}

#[tokio::test]
async fn audit_35_blocks_are_cut_at_the_limit() {
    // Exactly the limit, reached by the last document.
    assert_eq!(shape_of([100_000, 100_000, 62_144]).await, [(3, WRITTEN)]);
    // One more position moves the document that brings it into the next block.
    assert_eq!(shape_of([100_000, 100_000, 62_145]).await, [(2, 200_000), (1, 62_145)]);
    assert_eq!(shape_of([100_000, 100_000, 62_144, 1]).await, [(3, WRITTEN), (1, 1)]);
    // A single document of the limit has a block for itself.
    assert_eq!(shape_of([WRITTEN]).await, [(1, WRITTEN)]);
    assert_eq!(shape_of([5, WRITTEN, 7]).await, [(1, 5), (1, WRITTEN), (1, 7)]);
}

#[tokio::test]
async fn audit_35_the_128th_document_meets_the_limit() {
    let with_last = |last: usize| std::iter::repeat_n(2_000, 127).chain([last]);
    let rest = WRITTEN - 127 * 2_000;
    assert_eq!(shape_of(with_last(rest)).await, [(128, WRITTEN)]);
    assert_eq!(shape_of(with_last(rest).chain([3])).await, [(128, WRITTEN), (1, 3)]);
    assert_eq!(shape_of(with_last(rest + 1)).await, [(127, 254_000), (1, rest + 1)]);
}

#[tokio::test]
async fn audit_35_a_document_over_the_limit_is_refused() {
    for counts in [vec![WRITTEN + 1], vec![1, WRITTEN + 1, 1]] {
        let err = write_term(&docs_of(counts)).await.unwrap_err();
        assert!(matches!(err, StoreError::InvalidInput(_)), "{err:?}");
    }
}

#[test]
fn audit_35_a_wrong_document_count_is_refused() {
    // Both counts need a single block, as the three documents do.
    for df in [2, 4] {
        let (mut pix, mut ppos) = (Vec::new(), Vec::new());
        let mut pw = TermPostingWriter::begin(&mut pix, &mut ppos, df).unwrap();
        for ord in 0..3 {
            pw.push_doc(ord, &[ord]).unwrap();
        }
        let err = pw.finish().unwrap_err();
        assert!(matches!(err, StoreError::InvalidInput(_)), "{err:?}");
    }
    assert!(TermPostingWriter::begin(&mut Vec::new(), &mut Vec::new(), 0).is_err());
}

fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, &b| {
        (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

#[tokio::test]
async fn audit_35_small_documents_keep_their_bytes() {
    // 300 documents: `common` fills three blocks, the last of 44 documents.
    let texts: Vec<String> = (0..300u32)
        .map(|i| {
            let run = "echo ".repeat((i * i % 23) as usize);
            format!("common word{} {run}tail{} common {run}", i % 40, i % 3)
        })
        .collect();
    for (pix, ppos) in write_splits(&texts).await {
        // Lengths and digests of what release 0.9.1 writes for these texts.
        assert_eq!(
            [(pix.len(), fnv1a(&pix)), (ppos.len(), fnv1a(&ppos))],
            [(3608, 13_035_365_471_410_434_889), (1849, 8_149_120_015_436_698_749)]
        );
        let tm = term_meta(&pix, b"common").await;
        assert_eq!(tm.df, 300);
    }
}

/// The bytes of a `.ppos` block as releases up to 0.9.1 write it, whatever number of positions
/// `docs` have.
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

fn tfs_of(docs: &Docs) -> Vec<u32> {
    docs.iter().map(|(_, positions)| positions.len() as u32).collect()
}

/// Reads every document of a block on its own, from no more than the bytes of its range.
fn read_by_doc(block: &[u8], tfs: &[u32]) -> StoreResult<Vec<Vec<u32>>> {
    let layout = PposBlockLayout::new(&block[..1], tfs, block.len() as u64)?;
    (0..tfs.len())
        .map(|i| {
            let range = layout.doc_range(i)?;
            layout.decode_doc(i, &block[range.start as usize..range.end as usize])
        })
        .collect()
}

fn assert_refused<T>(res: StoreResult<T>) {
    match res {
        Err(StoreError::InvalidInput(_)) => {}
        Err(err) => panic!("expected InvalidInput, got {err:?}"),
        Ok(_) => panic!("expected InvalidInput, got a value"),
    }
}

#[test]
fn audit_35_old_blocks_are_read_up_to_the_read_limit() {
    let one_more = std::iter::repeat_n(8_192, 127).chain([8_193]);
    for (docs, total) in [
        (docs_of([8_192; 128]), 1_048_576usize),
        (docs_of(one_more), 1_048_577),
        (docs_of([32_768; 128]), 4_194_304),
    ] {
        let tfs = tfs_of(&docs);
        assert_eq!(tfs.iter().map(|&tf| tf as usize).sum::<usize>(), total);
        let got = read_by_doc(&old_block(&docs), &tfs).unwrap();
        assert!(got.iter().eq(docs.iter().map(|(_, p)| p)), "{total} positions read back differ");
    }
}

#[test]
fn audit_35_documents_are_found_at_any_bit() {
    // Counts that leave every remainder of eight, with the widths that a u32 position can take.
    for width in 0..=32u32 {
        let first = if width == 0 { 0 } else { u32::MAX >> (32 - width) };
        let docs: Docs = (0..128u32)
            .map(|i| {
                let n = if width == 0 { 1 } else { 1 + i * 5 % 13 };
                let first = if i % 3 == 0 { first.saturating_sub(n) } else { i % 2 * (first / 2) };
                (i, (first..first + n).collect())
            })
            .collect();
        let got = read_by_doc(&old_block(&docs), &tfs_of(&docs)).unwrap();
        assert!(got.iter().eq(docs.iter().map(|(_, p)| p)), "width {width}");
    }
}

#[test]
fn audit_35_corrupt_blocks_are_refused_without_allocating() {
    let full = vec![32_768u32; 128];
    let mut over = full.clone();
    over[127] += 1;
    // One bit for each position; the length would hold far more than 4,194,305 of them.
    assert!(PposBlockLayout::new(&[1], &full, 1 << 20).is_ok());
    assert_mem_cap_sync(4 * 1024, || {
        assert_refused(PposBlockLayout::new(&[1], &over, 1 << 20));
        assert_refused(PposBlockLayout::new(&[1], &[u32::MAX; 128], u64::MAX));
        // The counts promise one position, or one byte, more than the block holds.
        assert!(PposBlockLayout::new(&[8], &[100, 100], 201).is_ok());
        assert_refused(PposBlockLayout::new(&[8], &[100, 101], 201));
        assert_refused(PposBlockLayout::new(&[8], &[100, 100], 200));
        // Without a width, a document has a single position.
        assert!(PposBlockLayout::new(&[0], &[1, 1], 1).is_ok());
        assert_refused(PposBlockLayout::new(&[0], &[1, 2], 1));
        assert_refused(PposBlockLayout::new(&[57], &[1], 100));
        assert_refused(PposBlockLayout::new(&[], &[1], 0));
        // No writer puts so much into one document, and decoding it would take 16 MiB.
        let layout = PposBlockLayout::new(&[1], &[1, 4_194_303], 1 << 20).unwrap();
        assert!(layout.doc_range(0).is_ok());
        assert_refused(layout.doc_range(1));
        assert_refused(layout.doc_range(2));
    });
}

#[test]
fn audit_35_a_block_that_is_cut_off_is_refused() {
    let docs = docs_of([700; 128]);
    let tfs = tfs_of(&docs);
    let block = old_block(&docs);
    assert_refused(read_by_doc(&block[..block.len() - 1], &tfs));
    // The object ends before the block does.
    let layout = PposBlockLayout::new(&block, &tfs, block.len() as u64).unwrap();
    let range = layout.doc_range(127).unwrap();
    assert_eq!(range.end, block.len() as u64);
    assert_refused(layout.decode_doc(127, &block[range.start as usize..block.len() - 1]));
}

/// A small deterministic generator (xorshift64*).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn below(&mut self, n: u64) -> usize {
        (self.next() % n) as usize
    }
}

/// The blocks that the contract asks for: a block ends at 128 documents, and before the document
/// that would take it over the limit.
fn expected_shape(counts: &[usize]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let (mut docs, mut vals) = (0, 0);
    for &n in counts {
        if docs == 128 || (docs > 0 && vals + n > WRITTEN) {
            out.push((docs, vals));
            (docs, vals) = (0, 0);
        }
        docs += 1;
        vals += n;
    }
    out.push((docs, vals));
    out
}

#[tokio::test]
async fn audit_35_random_documents_are_cut_by_the_rule() {
    let mut rng = Rng(35);
    for round in 0..24 {
        // Blocks that end by documents, by positions, and by both in one term.
        let most = [40, 2_048, 4_096, 32_768, 131_072, 262_144][round % 6];
        let n = (1_200_000 / most).clamp(6, 400);
        let counts: Vec<usize> = (0..n)
            .map(|_| match rng.below(4) {
                0 => 1,
                1 => most,
                _ => 1 + rng.below(most as u64),
            })
            .collect();
        assert_eq!(shape_of(counts.iter().copied()).await, expected_shape(&counts), "{counts:?}");
    }
}

#[test]
fn audit_35_arbitrary_blocks_read_as_the_previous_release_reads_them() {
    let mut rng = Rng(91);
    let (mut read, mut refused) = (0, 0);
    for _ in 0..20_000 {
        // Every header byte, with a preference for widths that a u32 can need.
        let bits = if rng.below(4) == 0 { rng.below(256) as u8 } else { rng.below(34) as u8 };
        let tfs: Vec<u32> = (0..1 + rng.below(12)).map(|_| 1 + rng.below(20) as u32).collect();
        let need = (tfs.iter().sum::<u32>() as usize * usize::from(bits)).div_ceil(8);
        // Exact, longer by up to nine bytes, or cut off.
        let len = match rng.below(5) {
            0 => rng.below(need as u64 + 1),
            1 | 2 => need,
            _ => need + rng.below(10),
        };
        let mut block = vec![bits];
        // Mostly small values, so that wide blocks do not always overflow a position.
        let dense = rng.below(2) == 0;
        block.extend((0..len).map(|_| if dense || rng.below(24) == 0 { rng.next() as u8 } else { 0 }));
        match (v091::decode_ppos_block(&block, &tfs), read_by_doc(&block, &tfs)) {
            (Ok(old), Ok(new)) => {
                assert_eq!(old, new, "width {bits}, counts {tfs:?}");
                read += 1;
            }
            (Err(_), Err(StoreError::InvalidInput(_))) => refused += 1,
            (old, new) => panic!("width {bits}, counts {tfs:?}: {old:?} became {new:?}"),
        }
    }
    assert!(read > 5_000 && refused > 2_000, "{read} read, {refused} refused");
}

#[test]
fn audit_35_the_whole_block_decoder_keeps_its_limit() {
    use edge_store::search::codec::decode_ppos_block;
    let docs = docs_of([8_192; 128]);
    let got = decode_ppos_block(&old_block(&docs), &tfs_of(&docs)).unwrap();
    assert!(got.iter().eq(docs.iter().map(|(_, p)| p)));
    let docs = docs_of(std::iter::repeat_n(8_192, 127).chain([8_193]));
    assert_refused(decode_ppos_block(&old_block(&docs), &tfs_of(&docs)));
}
