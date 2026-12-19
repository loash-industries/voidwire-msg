//! QuiltV1 column planning (spec 5.6, Appendix A), with the same math as
//! examples/protocol.ts. The sealer uses it to decide when a quilt is full;
//! the Walrus publisher does the actual layout. M0 pins this against
//! walrus-core.

/// Grid and encoding parameters for a Walrus network.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Grid {
    pub n_shards: u64,
    /// Primary source symbols, n − 2f.
    pub rows: u64,
    /// Secondary source symbols, n − f.
    pub cols: u64,
    pub max_index_cols: u64,
}

impl Grid {
    /// Mainnet and testnet both run 1,000 shards: 334 rows by 667 columns.
    pub const WALRUS_1000: Grid = Grid {
        n_shards: 1000,
        rows: 334,
        cols: 667,
        max_index_cols: 10,
    };

    pub fn column_bytes(&self, symbol_size: u64) -> u64 {
        symbol_size * self.rows
    }

    /// Encoded size, which Walrus bills in 1 MiB units.
    pub fn encoded_bytes(&self, symbol_size: u64) -> u64 {
        self.n_shards * (self.n_shards * 64 + 32)
            + (self.rows + self.cols) * symbol_size * self.n_shards
    }

    pub fn billed_units(&self, symbol_size: u64) -> u64 {
        self.encoded_bytes(symbol_size).div_ceil(1 << 20)
    }
}

use crate::types::Slot;
use std::ops::Range;

/// QuiltPatchBlobHeader plus the identifier's length prefix.
const PATCH_HEADER: u64 = 6 + 2;
/// Fixed bytes of the quilt index.
const INDEX_BASE: u64 = 5 + 1;

/// Bytes a patch takes in the data columns.
pub fn patch_bytes(identifier: &str, data_len: u64) -> u64 {
    data_len + PATCH_HEADER + identifier.len() as u64
}

/// Bytes a patch adds to the quilt index.
pub fn index_entry_bytes(identifier: &str) -> u64 {
    2 + 1 + identifier.len() as u64 + 1
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    pub symbol_size: u64,
    pub column_bytes: u64,
    pub index_cols: u64,
    pub columns_used: u64,
    pub units: u64,
}

/// The smallest even symbol size that fits every patch, as the Walrus SDK
/// picks it. `patches` holds (identifier, data length). `None` when no
/// symbol size fits: each patch takes at least one column.
pub fn plan(grid: &Grid, patches: &[(&str, u64)]) -> Option<Plan> {
    let index_bytes = INDEX_BASE
        + patches
            .iter()
            .map(|(id, _)| index_entry_bytes(id))
            .sum::<u64>();
    let sizes: Vec<u64> = patches.iter().map(|(id, n)| patch_bytes(id, *n)).collect();
    if patches.len() as u64 + 1 > grid.cols {
        return None;
    }
    let mut s = 2;
    loop {
        let col = grid.column_bytes(s);
        let index_cols = index_bytes.div_ceil(col);
        if index_cols <= grid.max_index_cols {
            let used = index_cols + sizes.iter().map(|b| b.div_ceil(col)).sum::<u64>();
            if used <= grid.cols {
                return Some(Plan {
                    symbol_size: s,
                    column_bytes: col,
                    index_cols,
                    columns_used: used,
                    units: grid.billed_units(s),
                });
            }
        }
        s += 2;
    }
}

/// A pack fills one column or this many bytes, whichever is larger (5.6).
pub const MIN_PACK_BYTES: u64 = 16 * 1024;

/// Splits records, given by length, into packs in the order given: as many
/// whole records as fit in `target` bytes, and a record too big for that in
/// a pack of its own. The same greedy rule as examples/protocol.ts
/// `packMessages`. Each range is one pack's records.
pub fn pack_ranges(lens: &[u64], target: u64) -> Vec<Range<usize>> {
    let mut packs = Vec::new();
    let (mut start, mut size) = (0usize, 8u64);
    for (i, len) in lens.iter().enumerate() {
        let add = len + 4;
        if i > start && size + add > target {
            packs.push(start..i);
            start = i;
            size = 8;
        }
        size += add;
    }
    if start < lens.len() {
        packs.push(start..lens.len());
    }
    packs
}

/// Each record's slot, for packs from `pack_ranges`.
pub fn slots(packs: &[Range<usize>]) -> Vec<Slot> {
    packs
        .iter()
        .enumerate()
        .flat_map(|(p, r)| {
            (0..r.len()).map(move |i| Slot {
                pack: p as u16,
                index: i as u16,
            })
        })
        .collect()
}

/// The largest symbol size Walrus encodes with (a u16, kept even).
const MAX_SYMBOL_SIZE: u64 = 65_534;

/// Packs messages for a quilt and plans it (spec 5.6): the smallest symbol
/// size at which every pack, every other patch and the index fit the grid,
/// with messages packed at that size's column width (at least 16 KiB).
/// `lens` are the message records' lengths in accept order, and `others`
/// every other patch (chunks, meta, directory). The meta's length doesn't
/// depend on the slots, so it can be given up front. `None` if nothing fits.
pub fn pack_and_plan(
    grid: &Grid,
    lens: &[u64],
    others: &[(&str, u64)],
) -> Option<(Vec<Range<usize>>, Plan)> {
    let other_index: u64 = others.iter().map(|(id, _)| index_entry_bytes(id)).sum();
    let other_sizes: Vec<u64> = others.iter().map(|(id, n)| patch_bytes(id, *n)).collect();
    let mut s = 2;
    while s <= MAX_SYMBOL_SIZE {
        let col = grid.column_bytes(s);
        let packs = pack_ranges(lens, col.max(MIN_PACK_BYTES));
        if ((packs.len() + others.len()) as u64) < grid.cols && packs.len() <= u16::MAX as usize {
            let names: Vec<String> = (0..packs.len())
                .map(|i| crate::names::pack_name(i as u16))
                .collect();
            let index_bytes =
                INDEX_BASE + other_index + names.iter().map(|n| index_entry_bytes(n)).sum::<u64>();
            let index_cols = index_bytes.div_ceil(col);
            if index_cols <= grid.max_index_cols {
                let pack_cols: u64 = packs
                    .iter()
                    .zip(&names)
                    .map(|(r, n)| patch_bytes(n, pack_record_len(&lens[r.clone()])).div_ceil(col))
                    .sum();
                let used = index_cols
                    + pack_cols
                    + other_sizes.iter().map(|b| b.div_ceil(col)).sum::<u64>();
                if used <= grid.cols {
                    return Some((
                        packs,
                        Plan {
                            symbol_size: s,
                            column_bytes: col,
                            index_cols,
                            columns_used: used,
                            units: grid.billed_units(s),
                        },
                    ));
                }
            }
        }
        s += 2;
    }
    None
}

fn uleb_len(mut n: u64) -> u64 {
    let mut len = 1;
    while n >= 0x80 {
        n >>= 7;
        len += 1;
    }
    len
}

/// The encoded length of a `pack` record holding records of these lengths.
pub fn pack_record_len(lens: &[u64]) -> u64 {
    let data: u64 =
        uleb_len(lens.len() as u64) + lens.iter().map(|l| uleb_len(*l) + l).sum::<u64>();
    // Record: magic u16, format u8, type "pack", version u16, data.
    2 + 1 + uleb_len(4) + 4 + 2 + uleb_len(data) + data
}

/// Tracks whether patches still fit in one quilt at a fixed symbol size, so
/// the sealer can add bundles one at a time.
#[derive(Debug, Clone)]
pub struct Budget {
    grid: Grid,
    column_bytes: u64,
    index_bytes: u64,
    data_cols: u64,
}

impl Budget {
    pub fn new(grid: Grid, symbol_size: u64) -> Self {
        Self {
            grid,
            column_bytes: grid.column_bytes(symbol_size),
            index_bytes: INDEX_BASE,
            data_cols: 0,
        }
    }

    fn cost(&self, patches: &[(&str, u64)]) -> (u64, u64) {
        let idx = patches
            .iter()
            .map(|(id, _)| index_entry_bytes(id))
            .sum::<u64>();
        let cols = patches
            .iter()
            .map(|(id, n)| patch_bytes(id, *n).div_ceil(self.column_bytes))
            .sum::<u64>();
        (idx, cols)
    }

    fn fits_with(&self, idx: u64, cols: u64) -> bool {
        let index_cols = (self.index_bytes + idx).div_ceil(self.column_bytes);
        index_cols <= self.grid.max_index_cols
            && index_cols + self.data_cols + cols <= self.grid.cols
    }

    /// Whether these patches would fit on top of what's been added.
    pub fn fits(&self, patches: &[(&str, u64)]) -> bool {
        let (idx, cols) = self.cost(patches);
        self.fits_with(idx, cols)
    }

    /// Adds the patches if they fit, and says whether they did.
    pub fn try_add(&mut self, patches: &[(&str, u64)]) -> bool {
        let (idx, cols) = self.cost(patches);
        if !self.fits_with(idx, cols) {
            return false;
        }
        self.index_bytes += idx;
        self.data_cols += cols;
        true
    }

    pub fn columns_used(&self) -> u64 {
        self.index_bytes.div_ceil(self.column_bytes) + self.data_cols
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn units() {
        // A minimum blob bills 63 units, a full quilt at symbol size 8 bills 69 (spec 2.1).
        assert_eq!(Grid::WALRUS_1000.billed_units(2), 63);
        assert_eq!(Grid::WALRUS_1000.billed_units(8), 69);
        assert_eq!(Grid::WALRUS_1000.column_bytes(8), 2672);
    }

    #[test]
    fn packed_quilts_bill_as_the_spec_says() {
        // Spec 5.6: 63 units for a few messages, 71 for about 1,250 and 174
        // for a full quilt of about 18,000 (24 MiB of ~1,400-byte bundles,
        // with a meta of about 820 KiB).
        let g = Grid::WALRUS_1000;
        let few = pack_and_plan(&g, &[1_400; 3], &[("quilt.meta", 600)])
            .unwrap()
            .1;
        assert_eq!(few.units, 63);
        let full_n = 24 * 1024 * 1024 / 1_400;
        let lens = vec![1_400u64; full_n as usize];
        let (packs, full) = pack_and_plan(&g, &lens, &[("quilt.meta", 820 * 1024)]).unwrap();
        assert!(
            (165..=185).contains(&full.units),
            "{} units for {full_n} messages in {} packs",
            full.units,
            packs.len()
        );
        assert!(packs.len() < 660);
        assert!(
            pack_and_plan(&g, &[1_400; 1_250], &[("quilt.meta", 30_000)])
                .unwrap()
                .1
                .units
                <= 75
        );
    }

    #[test]
    fn no_plan_past_the_patch_limit() {
        let many: Vec<(String, u64)> = (0..700).map(|i| (format!("m{i}"), 10)).collect();
        let refs: Vec<(&str, u64)> = many.iter().map(|(n, l)| (n.as_str(), *l)).collect();
        assert!(plan(&Grid::WALRUS_1000, &refs).is_none());
    }

    #[test]
    fn about_645_typical_messages_per_quilt() {
        let ids: Vec<String> = (0..1000).map(|i| format!("{i:0>22}")).collect();
        let mut b = Budget::new(Grid::WALRUS_1000, 8);
        assert!(b.try_add(&[("~meta", 36_000)]));
        let n = ids
            .iter()
            .take_while(|id| b.try_add(&[(id.as_str(), 1_400)]))
            .count();
        assert!((640..=660).contains(&n), "{n} messages");
    }
}
