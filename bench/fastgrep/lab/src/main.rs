mod scan;
use memchr::{memchr_iter, memmem::Finder};
use regex::Regex;
use std::{collections::HashMap, hint::black_box, time::Instant};
type Index = HashMap<u32, (usize, Vec<u64>)>;
fn key(w: &[u8]) -> u32 {
    (w[0].to_ascii_lowercase() as u32) << 16
        | (w[1].to_ascii_lowercase() as u32) << 8
        | w[2].to_ascii_lowercase() as u32
}
fn build(texts: &[String]) -> Index {
    let mut ix = Index::new();
    let len = texts.len().div_ceil(64);
    for (i, t) in texts.iter().enumerate() {
        for w in t.as_bytes().windows(3) {
            let (n, b) = ix.entry(key(w)).or_insert_with(|| (0, vec![0; len]));
            let m = 1 << (i % 64);
            if b[i / 64] & m == 0 {
                *n += 1;
                b[i / 64] |= m
            }
        }
    }
    ix
}
fn candidates(ix: &Index, q: &str, all: &[usize], take: usize) -> Vec<usize> {
    if q.len() < 3 {
        return all.to_vec();
    }
    let mut rows = vec![];
    for w in q.as_bytes().windows(3) {
        let Some(row) = ix.get(&key(w)) else {
            return vec![];
        };
        rows.push(row);
    }
    rows.sort_unstable_by_key(|r| r.0);
    let mut v = Vec::new();
    for (i, &b) in rows[0].1.iter().enumerate() {
        let mut mask = b;
        for row in rows.iter().take(take).skip(1) {
            mask &= row.1[i]
        }
        while mask != 0 {
            v.push(64 * i + mask.trailing_zeros() as usize);
            mask &= mask - 1
        }
    }
    v
}
fn literal(texts: &[String], lines: &[Vec<u32>], ids: &[usize], q: &str) -> Vec<(usize, u32, u32)> {
    let f = Finder::new(q);
    let mut v = vec![];
    for &id in ids {
        for at in f.find_iter(texts[id].as_bytes()) {
            v.push((
                id,
                at as u32,
                lines[id].partition_point(|&nl| nl < at as u32) as u32 + 1,
            ))
        }
    }
    v
}
fn regex(texts: &[String], ids: &[usize], re: &Regex) -> Vec<(usize, Vec<u32>, Vec<u32>)> {
    ids.iter()
        .filter_map(|&i| {
            let hit = scan::scan_text(re, &texts[i], false, 10000).unwrap();
            if hit.starts.is_empty() {
                None
            } else {
                Some((i, hit.starts, hit.ends))
            }
        })
        .collect()
}
fn bench<T>(n: usize, b: usize, mut f: impl FnMut() -> T) -> String {
    for _ in 0..5 {
        black_box(f());
    }
    let mut v = vec![];
    for _ in 0..n {
        let t = Instant::now();
        for _ in 0..b {
            black_box(f());
        }
        v.push(t.elapsed().as_nanos() as f64 / (1000. * (b as f64)));
    }
    v.sort_by(f64::total_cmp);
    format!("{:.2}/{:.2}", v[n / 2], v[n * 95 / 100])
}
fn main() {
    let raw = std::fs::read(std::env::args().nth(1).unwrap()).unwrap();
    let mut texts = vec![];
    let mut p = 0;
    while p < raw.len() {
        let n = u32::from_le_bytes(raw[p..p + 4].try_into().unwrap()) as usize;
        p += 4;
        texts.push(String::from_utf8(raw[p..p + n].to_vec()).unwrap());
        p += n
    }
    let ids: Vec<_> = (0..texts.len()).collect();
    let start = Instant::now();
    let ix = build(&texts);
    let lines: Vec<Vec<u32>> = texts
        .iter()
        .map(|t| memchr_iter(b'\n', t.as_bytes()).map(|p| p as u32).collect())
        .collect();
    println!(
        "files={} build_ms={:.2} keys={} bitsets_bytes={} lines_bytes={}",
        ids.len(),
        start.elapsed().as_secs_f64() * 1000.,
        ix.len(),
        ix.len() * ids.len().div_ceil(64) * 8,
        lines.iter().map(|l| l.len() * 4).sum::<usize>()
    );
    println!("us p50/p95 - uncapped literal byte positions + line, no symbol/transport.");
    for q in [
        "fastGrepRegexOnFiles",
        "handleFastGrep",
        "readAdmittedSource",
        "tombstoneByPath",
        "NrekiEngine",
        "filePath",
        "return",
        "qqxNobody34871",
    ] {
        let expected = literal(&texts, &lines, &ids, q);
        let cand = |num| candidates(&ix, black_box(q), &ids, num);
        let full = || literal(&texts, &lines, &ids, black_box(q));
        let tri = || literal(&texts, &lines, &cand(3), black_box(q));
        let every = || literal(&texts, &lines, &cand(999), black_box(q));
        assert_eq!(expected, tri());
        assert_eq!(expected, every());
        let b = if cand(3).len() < 6 { 30 } else { 1 };
        println!(
            "{q}: hits={} candidates3/all={}/{} full={} filter3={} tri3={} triAll={}",
            expected.len(),
            cand(3).len(),
            cand(999).len(),
            bench(61, 1, full),
            bench(201, 50, || cand(3)),
            bench(101, b, tri),
            bench(101, b, every)
        );
    }

    study(&texts, &ids, &lines, &ix);
}

const MAX_OCC: usize = 512;
type Rare = HashMap<u32, Vec<(u32, u32)>>;
fn build_rare(texts: &[String]) -> Rare {
    let mut ix = Rare::new();
    for (i, s) in texts.iter().enumerate() {
        for (p, w) in s.as_bytes().windows(3).enumerate() {
            let v = ix.entry(key(w)).or_default();
            if v.len() <= MAX_OCC {
                v.push((i as u32, p as u32))
            }
        }
    }
    ix.retain(|_, v| v.len() <= MAX_OCC);
    for v in ix.values_mut() {
        v.shrink_to_fit()
    }
    ix.shrink_to_fit();
    ix
}
fn positions(
    rare: &Rare,
    q: &str,
    texts: &[String],
    lines: &[Vec<u32>],
) -> Option<Vec<(usize, u32, u32)>> {
    let (off, points) = q
        .as_bytes()
        .windows(3)
        .enumerate()
        .filter_map(|(o, w)| rare.get(&key(w)).map(|e| (o, e)))
        .min_by_key(|(_, v)| v.len())?;
    let mut hits = vec![];
    let mut next = (0, 0);
    for &(k, p) in points {
        let i = k as usize;
        let Some(start) = (p as usize).checked_sub(off) else {
            continue;
        };
        if (i, start) < next {
            continue;
        }
        if texts[i].as_bytes().get(start..start + q.len()) == Some(q.as_bytes()) {
            hits.push((
                i,
                start as u32,
                lines[i].partition_point(|&nl| nl < start as u32) as u32 + 1,
            ));
            next = (i, start + q.len());
        }
    }
    Some(hits)
}
fn line_map(texts: &[String]) -> Vec<Vec<u32>> {
    texts
        .iter()
        .map(|s| {
            let mut v = vec![0];
            let mut n = 0;
            for line in s.split_inclusive('\n') {
                n += line.encode_utf16().count() as u32;
                v.push(n)
            }
            v
        })
        .collect()
}
fn select(
    texts: &[String],
    lines: &[Vec<u32>],
    units: &[Vec<u32>],
    loc: &[(usize, u32, u32)],
    re: &Regex,
) -> Vec<(usize, Vec<u32>, Vec<u32>)> {
    let mut out: Vec<(usize, Vec<u32>, Vec<u32>)> = vec![];
    let mut last = None;
    for &(id, _, line) in loc {
        if last == Some((id, line)) {
            continue;
        }
        last = Some((id, line));
        let num = line as usize - 1;
        let left = if num == 0 {
            0
        } else {
            lines[id][num - 1] as usize + 1
        };
        let right = lines[id].get(num).map_or(texts[id].len(), |&v| v as usize);
        let base = units[id][num];
        let hit = scan::scan_text(re, &texts[id][left..right], false, 10000).unwrap();
        if hit.starts.is_empty() {
            continue;
        }
        if out.last().is_none_or(|v| v.0 != id) {
            out.push((id, vec![], vec![]))
        }
        let entry = out.last_mut().unwrap();
        entry.1.extend(hit.starts.into_iter().map(|v| v + base));
        entry.2.extend(hit.ends.into_iter().map(|v| v + base));
        assert!(entry.1.len() < 10000);
    }
    out
}
fn study(texts: &[String], ids: &[usize], lines: &[Vec<u32>], ix: &Index) {
    let t = Instant::now();
    let rare = build_rare(texts);
    let units = line_map(texts);
    println!(
        "rare index + u16 extra_build_ms={:.1} keys={} raw_postings_bytes={} u16_bytes={}",
        t.elapsed().as_secs_f64() * 1000.,
        rare.len(),
        rare.values().map(|v| v.len() * 8).sum::<usize>(),
        units.iter().map(|v| v.len() * 4).sum::<usize>()
    );
    for q in [
        "fastGrepRegexOnFiles",
        "handleFastGrep",
        "readAdmittedSource",
        "tombstoneByPath",
        "NrekiEngine",
        "filePath",
        "return",
        "qqxNobody34871",
    ] {
        let count = q
            .as_bytes()
            .windows(3)
            .filter_map(|w| rare.get(&key(w)).map(|v| v.len()))
            .min();
        let by_file = || {
            literal(
                texts,
                lines,
                &candidates(ix, black_box(q), ids, 3),
                black_box(q),
            )
        };
        let fast = || positions(&rare, black_box(q), texts, lines).unwrap_or_else(by_file);
        assert_eq!(literal(texts, lines, ids, q), fast());
        println!(
            "literal {q}: rarest={count:?} combined={}",
            bench(101, if count.is_some() { 30 } else { 1 }, fast)
        );
    }
    for q in [
        "fastGrepRegexOnFiles",
        "handleFastGrep",
        "readAdmittedSource",
        "tombstoneByPath",
        "NrekiEngine",
    ] {
        let pat = format!(
            "{}{}",
            q,
            r"[\x{9}-\x{d}\x{20}\x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}-\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]*\x{28}"
        );
        let re = Regex::new(&pat).unwrap();
        let cand = || candidates(ix, black_box(q), ids, 3);
        let by_file = || literal(texts, lines, &cand(), black_box(q));
        let fast = || positions(&rare, black_box(q), texts, lines).unwrap_or_else(by_file);
        let baseline = regex(texts, ids, &re);
        let full = || scan::scan_all(&re, texts, false, 10000);
        let tri = || regex(texts, &cand(), &re);
        let pre = || select(texts, lines, &units, &by_file(), &re);
        let opt = || select(texts, lines, &units, &fast(), &re);
        let cold = || {
            select(
                texts,
                lines,
                &units,
                &fast(),
                &Regex::new(black_box(&pat)).unwrap(),
            )
        };
        assert_eq!(baseline, tri());
        assert_eq!(baseline, pre());
        assert_eq!(baseline, opt());
        assert_eq!(baseline, cold());
        println!("regex {q}: hits={} parallel_full={} files_only={} files_lines={} rare_lines={} rare_lines_plus_compile={}",baseline.iter().map(|r|r.1.len()).sum::<usize>(),bench(41,1,full),bench(61,1,tri),bench(81,1,pre),bench(81,1,opt),bench(81,1,cold))
    }
    let noanchor=Regex::new(r"^[\x{0}-\x{9}\x{b}-\x{c}\x{e}-\x{2027}\x{202a}-\x{d7ff}\x{e000}-\x{ffff}\x{f0000}-\x{f07ff}]{140,}$").unwrap();
    println!(
        "unanchored ^.{{140,}}$ all_files={}",
        bench(61, 1, || scan::scan_all(&noanchor, texts, false, 10000))
    );
}
