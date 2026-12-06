//! The Voyage index's retrieval (src/search/vector-index.ts searchQuery): for
//! each int8 row, `s += q[j] * m[j]` in f64, in the order j = 0..dim, then
//! `s / 127` stored as f32; the rows sorted by score, highest first, equal
//! scores in row order (JavaScript's sort is stable), the first k kept.
//!
//! Rows run in parallel; each row's sum keeps JavaScript's order, so every
//! score is the same float. No SIMD across a row: reordering the additions
//! would round differently.

use rayon::prelude::*;
use std::cmp::Ordering;

pub fn top_k(matrix: &[i8], dim: usize, query: &[f64], k: usize) -> Result<(Vec<u32>, Vec<f32>), String> {
    if dim == 0 || query.len() != dim || matrix.len() % dim != 0 {
        return Err("vector dimension mismatch".into());
    }
    if query.iter().any(|x| !x.is_finite()) {
        return Err("query vector is not finite".into());
    }
    let scores: Vec<f32> = matrix
        .par_chunks_exact(dim)
        .map(|row| {
            let mut s = 0.0f64;
            for (q, &m) in query.iter().zip(row) {
                s += q * f64::from(m);
            }
            (s / 127.0) as f32
        })
        .collect();
    let rank = |a: &u32, b: &u32| -> Ordering {
        scores[*b as usize]
            .partial_cmp(&scores[*a as usize])
            .unwrap_or(Ordering::Equal)
            .then(a.cmp(b))
    };
    let mut order: Vec<u32> = (0..scores.len() as u32).collect();
    let k = k.min(order.len());
    if k == 0 {
        return Ok((Vec::new(), Vec::new()));
    }
    if k < order.len() {
        order.select_nth_unstable_by(k - 1, rank);
        order.truncate(k);
    }
    order.sort_unstable_by(rank);
    let top = order.iter().map(|&i| scores[i as usize]).collect();
    Ok((order, top))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ties_keep_row_order_and_k_is_capped() {
        let matrix: Vec<i8> = vec![1, 0, 3, 0, 1, 0, 3, 0];
        let (idx, scores) = top_k(&matrix, 2, &[1.0, 0.0], 10).unwrap();
        assert_eq!(idx, vec![1, 3, 0, 2]);
        assert_eq!(scores, vec![3.0 / 127.0, 3.0 / 127.0, 1.0 / 127.0, 1.0 / 127.0]);
        let (idx, _) = top_k(&matrix, 2, &[1.0, 0.0], 3).unwrap();
        assert_eq!(idx, vec![1, 3, 0]);
    }

    #[test]
    fn the_sum_is_sequential_f64() {
        let query = [0.1f64, 0.2, 0.3];
        let row: [i8; 3] = [127, -128, 5];
        let mut s = 0.0f64;
        for j in 0..3 {
            s += query[j] * f64::from(row[j]);
        }
        let (_, scores) = top_k(&row, 3, &query, 1).unwrap();
        assert_eq!(scores[0].to_bits(), ((s / 127.0) as f32).to_bits());
    }

    #[test]
    fn rejects_mismatched_or_non_finite_input() {
        assert!(top_k(&[1, 2, 3], 2, &[1.0, 2.0], 1).is_err());
        assert!(top_k(&[1, 2], 2, &[1.0], 1).is_err());
        assert!(top_k(&[1, 2], 2, &[f64::NAN, 1.0], 1).is_err());
        assert_eq!(top_k(&[], 2, &[1.0, 2.0], 5).unwrap(), (vec![], vec![]));
    }
}
