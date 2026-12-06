//! nreki-core: NREKI's optional native accelerator (Node-API, napi-rs).
//!
//! Loaded by src/native/accelerator.ts when built for the platform; without it
//! NREKI runs the same algorithms in JavaScript. Each engine returns what the
//! JavaScript path returns (tests/native-accelerator-parity.test.ts).

pub mod scan;
pub mod topk;

#[cfg(feature = "node")]
// Under `cargo test` napi-derive registers nothing, so the exports look unused.
#[cfg_attr(test, allow(dead_code))]
mod node {
    use napi::bindgen_prelude::{Float64Array, Int8Array};
    use napi::{Error, Result};
    use napi_derive::napi;

    /// Changes whenever a function below or its result changes: the loader
    /// refuses an addon built for another version of NREKI.
    #[napi]
    pub fn abi_version() -> u32 {
        2
    }

    /// The matches of one text, as UTF-16 offsets.
    #[napi(object)]
    pub struct TextScan {
        pub truncated: bool,
        pub starts: Vec<u32>,
        pub ends: Vec<u32>,
    }

    /// fast_grep's regex, compiled once per search.
    #[napi]
    pub struct RegexScanner {
        re: regex::Regex,
        multiline: bool,
        max: usize,
    }

    #[napi]
    impl RegexScanner {
        #[napi(constructor)]
        pub fn new(pattern: String, multiline: bool, max_matches: u32) -> Result<Self> {
            let re = regex::Regex::new(&pattern).map_err(|e| Error::from_reason(e.to_string()))?;
            Ok(RegexScanner { re, multiline, max: max_matches.max(1) as usize })
        }

        /// Per text: null when JavaScript must scan it, else its matches. A panic
        /// becomes a JavaScript error, never an abort of the server.
        #[napi(catch_unwind)]
        pub fn scan(&self, texts: Vec<String>) -> Vec<Option<TextScan>> {
            crate::scan::scan_all(&self.re, &texts, self.multiline, self.max)
                .into_iter()
                .map(|s| s.map(|s| TextScan { truncated: s.truncated, starts: s.starts, ends: s.ends }))
                .collect()
        }
    }

    #[napi(object)]
    pub struct TopK {
        pub indices: Vec<u32>,
        pub scores: Vec<f64>,
    }

    /// The Voyage index's scores and top k. `matrix` is read in place.
    #[napi(catch_unwind)]
    pub fn dot_top_k(matrix: Int8Array, dim: u32, query: Float64Array, k: u32) -> Result<TopK> {
        let (indices, scores) =
            crate::topk::top_k(&matrix, dim as usize, &query, k as usize).map_err(Error::from_reason)?;
        Ok(TopK { indices, scores: scores.into_iter().map(f64::from).collect() })
    }
}
