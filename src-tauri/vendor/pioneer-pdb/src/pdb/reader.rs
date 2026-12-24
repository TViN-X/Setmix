//! Reader for DeviceSQL `export.pdb` files (used to merge new playlists and
//! tracks into an existing Pioneer/rekordbox USB library).

use super::page::{HEAP_START, PAGE_LEN};
use super::rows::TrackRow;
use super::writer::{Export, ExportPlaylist};
use std::collections::HashMap;

const NONE: u32 = 0x03FF_FFFF;
const GROUP_BYTES: usize = 36;

fn u16_le(buf: &[u8], off: usize) -> Option<u16> {
    let slice = buf.get(off..off + 2)?;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

fn u32_le(buf: &[u8], off: usize) -> Option<u32> {
    let slice = buf.get(off..off + 4)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// Decode a DeviceSQL string starting at `off` inside a row slice.
pub fn decode_string(buf: &[u8], off: usize) -> String {
    let Some(&head) = buf.get(off) else {
        return String::new();
    };
    if head & 1 == 1 {
        let total_len = (head >> 1) as usize;
        if total_len <= 1 {
            return String::new();
        }
        let str_len = total_len - 1;
        let end = (off + 1 + str_len).min(buf.len());
        return String::from_utf8_lossy(&buf[off + 1..end]).into_owned();
    }
    if head == 0x40 {
        let Some(len) = u16_le(buf, off + 1) else {
            return String::new();
        };
        let str_len = len as usize;
        let start = off + 4;
        let end = (start + str_len).min(buf.len());
        if start >= end {
            return String::new();
        }
        return String::from_utf8_lossy(&buf[start..end]).into_owned();
    }
    if head == 0x90 {
        let Some(len) = u16_le(buf, off + 1) else {
            return String::new();
        };
        let byte_len = len as usize;
        let start = off + 4;
        let end = (start + byte_len).min(buf.len());
        if start >= end {
            return String::new();
        }
        let units: Vec<u16> = buf[start..end]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    String::new()
}

fn page_rows(page: &[u8]) -> Vec<&[u8]> {
    if page.len() < PAGE_LEN {
        return Vec::new();
    }
    // Index pages have bit 0x40 set at 0x1b; data pages have 0x24.
    if (page[0x1b] & 0x40) != 0 {
        return Vec::new();
    }
    let n_low = page[0x18] as usize;
    let n_mid = ((page[0x19] & 0x1f) as usize) << 8;
    let num_rows = n_low | n_mid;
    if num_rows == 0 || num_rows > 0x1fff {
        return Vec::new();
    }

    let mut out = Vec::with_capacity(num_rows);
    let num_groups = (num_rows + 15) / 16;
    for g in 0..num_groups {
        let base = PAGE_LEN - g * GROUP_BYTES;
        if base < 6 {
            break;
        }
        let Some(present_mask) = u16_le(page, base - 4) else {
            break;
        };
        for slot in 0..16 {
            let idx = g * 16 + slot;
            if idx >= num_rows {
                break;
            }
            if (present_mask & (1u16 << slot)) == 0 {
                continue;
            }
            let at = base - 6 - 2 * slot;
            if at < HEAP_START {
                continue;
            }
            let Some(heap_off) = u16_le(page, at) else {
                continue;
            };
            let start = HEAP_START + heap_off as usize;
            if start < page.len() {
                out.push(&page[start..]);
            }
        }
    }
    out
}

fn collect_table_rows<'a>(bytes: &'a [u8], first_page: u32) -> Vec<&'a [u8]> {
    let total_pages = bytes.len() / PAGE_LEN;
    let mut rows = Vec::new();
    let mut cur = first_page;
    let mut visited = 0usize;
    while cur != NONE && (cur as usize) < total_pages && visited < total_pages {
        visited += 1;
        let off = (cur as usize) * PAGE_LEN;
        let page = &bytes[off..off + PAGE_LEN];
        rows.extend(page_rows(page));
        let Some(next) = u32_le(page, 0x0c) else {
            break;
        };
        if next == cur {
            break;
        }
        cur = next;
    }
    rows
}

/// Read an existing `export.pdb` into an [`Export`] struct, preserving tracks,
/// artists, albums, genres, labels, keys, artworks, history and playlists.
pub fn read_export(bytes: &[u8]) -> Result<Export, String> {
    if bytes.len() < PAGE_LEN || bytes.len() % PAGE_LEN != 0 {
        return Err("Повреждённый файл export.pdb (неверный размер).".into());
    }
    let num_tables = u32_le(bytes, 0x08).ok_or("Не удалось прочитать заголовок export.pdb.")?;
    if num_tables == 0 || num_tables > 64 {
        return Err("Некорректное число таблиц в export.pdb.".into());
    }

    let mut table_first_page: HashMap<u32, u32> = HashMap::new();
    for i in 0..num_tables as usize {
        let off = 0x1c + i * 16;
        let Some(ty) = u32_le(bytes, off) else {
            break;
        };
        let Some(first) = u32_le(bytes, off + 8) else {
            break;
        };
        table_first_page.insert(ty, first);
    }

    let mut export = Export {
        device_name: "Setmix".into(),
        ..Default::default()
    };

    // 0x01: Genres
    if let Some(&fp) = table_first_page.get(&0x01) {
        for r in collect_table_rows(bytes, fp) {
            if let Some(id) = u32_le(r, 0) {
                export.genres.push((id, decode_string(r, 4)));
            }
        }
    }
    // 0x04: Labels
    if let Some(&fp) = table_first_page.get(&0x04) {
        for r in collect_table_rows(bytes, fp) {
            if let Some(id) = u32_le(r, 0) {
                export.labels.push((id, decode_string(r, 4)));
            }
        }
    }
    // 0x05: Keys
    if let Some(&fp) = table_first_page.get(&0x05) {
        for r in collect_table_rows(bytes, fp) {
            if let Some(id) = u32_le(r, 0) {
                export.keys.push((id, decode_string(r, 8)));
            }
        }
    }
    // 0x02: Artists
    if let Some(&fp) = table_first_page.get(&0x02) {
        for r in collect_table_rows(bytes, fp) {
            let Some(kind) = u16_le(r, 0) else { continue };
            let Some(id) = u32_le(r, 4) else { continue };
            let name_off = if kind == 0x64 {
                u16_le(r, 10).map(|v| v as usize)
            } else {
                r.get(9).map(|&v| v as usize)
            };
            if let Some(no) = name_off {
                export.artists.push((id, decode_string(r, no)));
            }
        }
    }
    // 0x03: Albums
    if let Some(&fp) = table_first_page.get(&0x03) {
        for r in collect_table_rows(bytes, fp) {
            let Some(kind) = u16_le(r, 0) else { continue };
            let Some(artist_id) = u32_le(r, 8) else { continue };
            let Some(id) = u32_le(r, 12) else { continue };
            let name_off = if kind == 0x84 {
                u16_le(r, 22).map(|v| v as usize)
            } else {
                r.get(21).map(|&v| v as usize)
            };
            if let Some(no) = name_off {
                export.albums.push((id, artist_id, decode_string(r, no)));
            }
        }
    }
    // 0x0d: Artworks
    if let Some(&fp) = table_first_page.get(&0x0d) {
        for r in collect_table_rows(bytes, fp) {
            if let Some(id) = u32_le(r, 0) {
                export.artworks.push((id, decode_string(r, 4)));
            }
        }
    }
    // 0x00: Tracks
    if let Some(&fp) = table_first_page.get(&0x00) {
        for r in collect_table_rows(bytes, fp) {
            if r.len() < 0x88 {
                continue;
            }
            let str_at = |idx: usize| -> String {
                let Some(off) = u16_le(r, 0x5e + idx * 2) else {
                    return String::new();
                };
                decode_string(r, off as usize)
            };
            let track = TrackRow {
                sample_rate: u32_le(r, 0x08).unwrap_or(44100),
                composer_id: u32_le(r, 0x0c).unwrap_or(0),
                file_size: u32_le(r, 0x10).unwrap_or(0),
                master_content_id: u32_le(r, 0x14).unwrap_or(0),
                artwork_id: u32_le(r, 0x1c).unwrap_or(0),
                key_id: u32_le(r, 0x20).unwrap_or(0),
                original_artist_id: u32_le(r, 0x24).unwrap_or(0),
                label_id: u32_le(r, 0x28).unwrap_or(0),
                remixer_id: u32_le(r, 0x2c).unwrap_or(0),
                bitrate: u32_le(r, 0x30).unwrap_or(0),
                track_number: u32_le(r, 0x34).unwrap_or(0),
                tempo: u32_le(r, 0x38).unwrap_or(0),
                genre_id: u32_le(r, 0x3c).unwrap_or(0),
                album_id: u32_le(r, 0x40).unwrap_or(0),
                artist_id: u32_le(r, 0x44).unwrap_or(0),
                id: u32_le(r, 0x48).unwrap_or(0),
                disc_number: u16_le(r, 0x4c).unwrap_or(0),
                play_count: u16_le(r, 0x4e).unwrap_or(0),
                year: u16_le(r, 0x50).unwrap_or(0),
                sample_depth: u16_le(r, 0x52).unwrap_or(16),
                duration_seconds: u16_le(r, 0x54).unwrap_or(0),
                color_id: r[0x58],
                rating: r[0x59],
                file_type: u16_le(r, 0x5a).unwrap_or(1),
                date_created: str_at(10),
                release_date: str_at(11),
                mix_name: str_at(12),
                analyze_path: str_at(14),
                date_added: str_at(15),
                comment: str_at(16),
                title: str_at(17),
                filename: str_at(19),
                file_path: str_at(20),
            };
            if track.id > 0 {
                export.tracks.push(track);
            }
        }
    }

    // 0x07: Playlist tree & 0x08: Playlist entries
    let mut entries_by_pl: HashMap<u32, Vec<(u32, u32)>> = HashMap::new();
    if let Some(&fp) = table_first_page.get(&0x08) {
        for r in collect_table_rows(bytes, fp) {
            let (Some(entry_idx), Some(track_id), Some(pl_id)) =
                (u32_le(r, 0), u32_le(r, 4), u32_le(r, 8))
            else {
                continue;
            };
            entries_by_pl.entry(pl_id).or_default().push((entry_idx, track_id));
        }
    }
    if let Some(&fp) = table_first_page.get(&0x07) {
        for r in collect_table_rows(bytes, fp) {
            let (Some(parent), Some(sort_order), Some(id), Some(is_folder_raw)) =
                (u32_le(r, 0), u32_le(r, 8), u32_le(r, 12), u32_le(r, 16))
            else {
                continue;
            };
            let name = decode_string(r, 20);
            let mut list = entries_by_pl.remove(&id).unwrap_or_default();
            list.sort_by_key(|&(idx, _)| idx);
            let track_ids = list.into_iter().map(|(_, tid)| tid).collect();
            export.playlists.push(ExportPlaylist {
                id,
                parent,
                sort_order,
                is_folder: is_folder_raw != 0,
                name,
                track_ids,
            });
        }
    }

    // 0x0b / 0x0c: History
    if let Some(&fp) = table_first_page.get(&0x0b) {
        for r in collect_table_rows(bytes, fp) {
            if let Some(id) = u32_le(r, 0) {
                export.history_lists.push((id, decode_string(r, 4)));
            }
        }
    }
    if let Some(&fp) = table_first_page.get(&0x0c) {
        for r in collect_table_rows(bytes, fp) {
            if let (Some(tid), Some(lid), Some(idx)) = (u32_le(r, 0), u32_le(r, 4), u32_le(r, 8)) {
                export.history_entries.push((tid, lid, idx));
            }
        }
    }

    Ok(export)
}
