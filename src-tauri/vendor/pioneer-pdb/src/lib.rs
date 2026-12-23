//! Minimal vendored subset of baken-export 4.20.1: DeviceSQL `export.pdb` serialization.
//! Upstream: https://github.com/M-Igashi/baken (MIT, see LICENSE).

pub mod pdb;

pub const DEFAULT_COLUMNS: [&str; 4] = ["Genre", "Components", "Situation", "Untitled Column"];

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Root {
    #[default]
    Pioneer,
    Hidden,
}