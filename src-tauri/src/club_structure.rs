//! Клубная разметка структуры трека (этап 0).
//!
//! Чистый Rust без модельных весов. На тактовой сетке считаются тактовые
//! признаки: RMS полос sub/mid/high/full, устойчивость бочки по долям
//! (`kick_min` — минимум энергии саба из четырёх долей такта), спектральный
//! centroid, rolloff85 и спектральный flux/плотность онсетов. Границы фраз
//! ищутся по novelty на 4/8-тактовой сетке через DP, затем сегменты
//! размечаются в клубной таксономии:
//!
//! `intro` → `breakdown`/`groove` → `buildup` → `drop` → … → `outro`.
//!
//! В отличие от поп-таксономии (`verse`/`chorus`) клубная структура
//! энергетическая: дроп — пик энергии с бочкой, брейкдаун — снятая энергия
//! или отсутствие бочки, билдап — рост яркости/онсетов/среза баса перед дропом.

use crate::analysis::TrackSection;
use rustfft::{num_complex::Complex, FftPlanner};
use std::sync::OnceLock;
use tract_onnx::prelude::*;

type TractRunnable =
  std::sync::Arc<tract_onnx::tract_core::model::typed::TypedSimplePlan>;

static MODEL_BYTES: &[u8] = include_bytes!("../models/structure_club.onnx");
static ONNX_MODEL: OnceLock<Option<TractRunnable>> = OnceLock::new();

const ONNX_IN_DIM: usize = 96;
const ONNX_N_MELS: usize = 32;
const ONNX_N_CHROMA: usize = 12;
const ONNX_NUM_CLASSES: usize = 6;
const ONNX_FFT_SIZE: usize = 2048;
const ONNX_FRAMES_PER_BEAT: usize = 8;
const ONNX_MIN_BARS: usize = 4;

fn get_onnx_model() -> Option<&'static TractRunnable> {
  ONNX_MODEL
    .get_or_init(|| {
      let init = (|| -> Result<TractRunnable, String> {
        let mut cursor = std::io::Cursor::new(MODEL_BYTES);
        let mut model = tract_onnx::onnx()
          .model_for_read(&mut cursor)
          .map_err(|e| e.to_string())?;
        let sym_t = model.symbols.sym("T");
        model
          .set_input_fact(
            0,
            InferenceFact::dt_shape(
              f32::datum_type(),
              tvec!(TDim::from(1), TDim::from(sym_t), TDim::from(ONNX_IN_DIM as i64)),
            ),
          )
          .map_err(|e| e.to_string())?;
        model
          .into_optimized()
          .map_err(|e| e.to_string())?
          .into_runnable()
          .map_err(|e| e.to_string())
      })();
      match init {
        Ok(plan) => Some(plan),
        Err(err) => {
          eprintln!("[club_structure] tract-onnx init failed, falling back to DSP: {err}");
          None
        }
      }
    })
    .as_ref()
}

#[inline]
fn hz_to_mel(f: f64) -> f64 {
  2595.0 * (1.0 + f / 700.0).log10()
}

#[inline]
fn mel_to_hz(m: f64) -> f64 {
  700.0 * (10.0_f64.powf(m / 2595.0) - 1.0)
}

/// Детерминированный треугольный HTK mel-фильтрбанк (32 × 1025), 1-в-1 с `extract_bar_features.py`.
fn build_mel_filterbank(sr: u32) -> Vec<Vec<(usize, f32)>> {
  let n_freqs = ONNX_FFT_SIZE / 2 + 1;
  let hz_per_bin = f64::from(sr) / ONNX_FFT_SIZE as f64;
  let m_lo = hz_to_mel(30.0);
  let m_hi = hz_to_mel(10_500.0);
  let step = (m_hi - m_lo) / (ONNX_N_MELS + 1) as f64;
  let hz_pts: Vec<f64> = (0..(ONNX_N_MELS + 2))
    .map(|i| mel_to_hz(m_lo + i as f64 * step))
    .collect();

  let mut fb = Vec::with_capacity(ONNX_N_MELS);
  for m in 0..ONNX_N_MELS {
    let f_l = hz_pts[m];
    let f_c = hz_pts[m + 1];
    let f_r = hz_pts[m + 2];
    let mut row = Vec::new();
    let mut sum = 0.0f64;
    for k in 0..n_freqs {
      let f = k as f64 * hz_per_bin;
      let up = if f_c > f_l { (f - f_l) / (f_c - f_l) } else { 0.0 };
      let dn = if f_r > f_c { (f_r - f) / (f_r - f_c) } else { 0.0 };
      let w = up.min(dn).max(0.0);
      if w > 0.0 {
        row.push((k, w));
        sum += w;
      }
    }
    let inv = if sum > 1e-12 { 1.0 / sum } else { 0.0 };
    fb.push(row.into_iter().map(|(k, w)| (k, (w * inv) as f32)).collect());
  }
  fb
}

fn zscore_clip_matrix(mat: &mut [f64], rows: usize, cols: usize, clip: f64) {
  if rows == 0 {
    return;
  }
  for c in 0..cols {
    let mut sum = 0.0f64;
    for r in 0..rows {
      sum += mat[r * cols + c];
    }
    let mu = sum / rows as f64;
    let mut var = 0.0f64;
    for r in 0..rows {
      let d = mat[r * cols + c] - mu;
      var += d * d;
    }
    let sd = (var / rows as f64).sqrt().max(1e-5);
    for r in 0..rows {
      let z = (mat[r * cols + c] - mu) / sd;
      mat[r * cols + c] = z.clamp(-clip, clip);
    }
  }
}

/// Извлекает 76-мерные тактовые признаки (строго повторяет `extract_bar_features.py`).
/// Возвращает `(features [total_bars * 76], sub_norm, mid_norm, high_norm, full_norm)`.
fn extract_bar_features_onnx(
  samples: &[f32],
  sr: u32,
  bpm: f64,
  first_beat_ms: f64,
  total_bars: usize,
) -> Option<(Vec<f32>, Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>)> {
  if samples.len() < ONNX_FFT_SIZE
    || sr == 0
    || total_bars < 12
    || !bpm.is_finite()
    || bpm <= 0.0
  {
    return None;
  }

  let duration_sec = samples.len() as f64 / f64::from(sr);
  let beat_ms = 60_000.0 / bpm;
  let bar_ms = 240_000.0 / bpm;
  let hop = (((60.0 / bpm) * f64::from(sr)) / ONNX_FRAMES_PER_BEAT as f64)
    .round()
    .clamp(128.0, 4096.0) as usize;
  let n_frames = (samples.len() - ONNX_FFT_SIZE) / hop + 1;
  if n_frames < 8 {
    return None;
  }

  let hz_per_bin = f64::from(sr) / ONNX_FFT_SIZE as f64;
  let bin_full_lo = ((30.0 / hz_per_bin).floor() as usize).max(1);
  let bin_full_hi = ((10_500.0 / hz_per_bin).ceil() as usize).min(ONNX_FFT_SIZE / 2 - 1);
  let bin_sub_lo = ((30.0 / hz_per_bin).floor() as usize).max(1);
  let bin_sub_hi = ((140.0 / hz_per_bin).ceil() as usize).min(ONNX_FFT_SIZE / 2 - 1);
  let bin_mid_lo = ((250.0 / hz_per_bin).floor() as usize).max(1);
  let bin_mid_hi = ((1800.0 / hz_per_bin).ceil() as usize).min(ONNX_FFT_SIZE / 2 - 1);
  let bin_high_lo = ((2000.0 / hz_per_bin).floor() as usize).max(1);
  let bin_high_hi = ((10_500.0 / hz_per_bin).ceil() as usize).min(ONNX_FFT_SIZE / 2 - 1);

  let n_full = bin_full_hi.saturating_sub(bin_full_lo) + 1;
  let n_high = bin_high_hi.saturating_sub(bin_high_lo) + 1;
  let n_spec = ONNX_FFT_SIZE / 2 + 1;

  let mel_fb = build_mel_filterbank(sr);
  let window: Vec<f32> = (0..ONNX_FFT_SIZE)
    .map(|i| {
      0.5 * (1.0 - (2.0 * std::f32::consts::PI * i as f32 / (ONNX_FFT_SIZE - 1) as f32).cos())
    })
    .collect();

  let mut planner = FftPlanner::<f32>::new();
  let fft = planner.plan_fft_forward(ONNX_FFT_SIZE);
  let mut buf = vec![Complex::new(0.0f32, 0.0f32); ONNX_FFT_SIZE];
  let mut mag = vec![0.0f32; n_spec];

  let mut prev_full_n = vec![0.0f64; n_full];
  let mut prev_high_n = vec![0.0f64; n_high];

  let mut mel_s1 = vec![0.0f64; total_bars * ONNX_N_MELS];
  let mut mel_s2 = vec![0.0f64; total_bars * ONNX_N_MELS];
  let mut chroma_s = vec![0.0f64; total_bars * ONNX_N_CHROMA];
  let mut sub_s = vec![0.0f64; total_bars];
  let mut mid_s = vec![0.0f64; total_bars];
  let mut high_s = vec![0.0f64; total_bars];
  let mut full_s = vec![0.0f64; total_bars];
  let mut cent_s = vec![0.0f64; total_bars];
  let mut roll_s = vec![0.0f64; total_bars];
  let mut flux_s = vec![0.0f64; total_bars];
  let mut hflux_s = vec![0.0f64; total_bars];
  let mut bar_cnt = vec![0usize; total_bars];

  // Предвычисляем соответствие FFT-бинов классам высоты (60–2400 Гц -> 0..11)
  let chroma_map: Vec<(usize, usize)> = (1..n_spec)
    .filter_map(|k| {
      let f = k as f64 * hz_per_bin;
      if (60.0..=2400.0).contains(&f) {
        let midi = 69.0 + 12.0 * (f / 440.0).log2();
        let pc = ((midi.round() as i64).rem_euclid(12)) as usize;
        Some((k, pc))
      } else {
        None
      }
    })
    .collect();

  let total_beats = total_bars * 4;
  let mut bk_sum = vec![0.0f64; total_beats];
  let mut bk_cnt = vec![0usize; total_beats];

  for frame in 0..n_frames {
    let pos = frame * hop;
    for i in 0..ONNX_FFT_SIZE {
      buf[i] = Complex::new(samples[pos + i] * window[i], 0.0);
    }
    fft.process(&mut buf);
    for k in 0..n_spec {
      mag[k] = (buf[k].re * buf[k].re + buf[k].im * buf[k].im).sqrt();
    }

    // Band RMS & spectral features
    let mut full_sq = 0.0f64;
    let mut total_mag = 0.0f64;
    let mut weighted = 0.0f64;
    for k in bin_full_lo..=bin_full_hi {
      let m = mag[k] as f64;
      full_sq += m * m;
      total_mag += m;
      weighted += m * (k as f64 * hz_per_bin);
    }
    let full_rms = (full_sq / n_full.max(1) as f64).sqrt();
    let norm_full = full_sq.sqrt().max(1e-9);
    let centroid = if total_mag > 1e-9 {
      weighted / total_mag
    } else {
      0.0
    };
    let mut acc = 0.0f64;
    let mut rolloff = 0.0f64;
    let target = total_mag * 0.85;
    if total_mag > 1e-9 {
      for k in bin_full_lo..=bin_full_hi {
        acc += mag[k] as f64;
        if acc >= target {
          rolloff = k as f64 * hz_per_bin;
          break;
        }
      }
    }

    let mut sub_sq = 0.0f64;
    for k in bin_sub_lo..=bin_sub_hi {
      let m = mag[k] as f64;
      sub_sq += m * m;
    }
    let sub_rms = (sub_sq / (bin_sub_hi - bin_sub_lo + 1).max(1) as f64).sqrt();

    let mut mid_sq = 0.0f64;
    for k in bin_mid_lo..=bin_mid_hi {
      let m = mag[k] as f64;
      mid_sq += m * m;
    }
    let mid_rms = (mid_sq / (bin_mid_hi - bin_mid_lo + 1).max(1) as f64).sqrt();

    let mut high_sq = 0.0f64;
    for k in bin_high_lo..=bin_high_hi {
      let m = mag[k] as f64;
      high_sq += m * m;
    }
    let high_rms = (high_sq / n_high.max(1) as f64).sqrt();
    let norm_high = high_sq.sqrt().max(1e-9);

    let mut f_flux = 0.0f64;
    for j in 0..n_full {
      let v = mag[bin_full_lo + j] as f64 / norm_full;
      if frame == 0 {
        f_flux += v;
      } else {
        let d = v - prev_full_n[j];
        if d > 0.0 {
          f_flux += d;
        }
      }
      prev_full_n[j] = v;
    }

    let mut hf_flux = 0.0f64;
    for j in 0..n_high {
      let v = mag[bin_high_lo + j] as f64 / norm_high;
      if frame == 0 {
        hf_flux += v;
      } else {
        let d = v - prev_high_n[j];
        if d > 0.0 {
          hf_flux += d;
        }
      }
      prev_high_n[j] = v;
    }

    let t_ms = ((pos as f64 + ONNX_FFT_SIZE as f64 / 2.0) / f64::from(sr)) * 1000.0;
    if t_ms < first_beat_ms {
      continue;
    }
    let rel_ms = t_ms - first_beat_ms;
    let b = (rel_ms / bar_ms).floor() as usize;
    if b < total_bars {
      bar_cnt[b] += 1;
      sub_s[b] += sub_rms;
      mid_s[b] += mid_rms;
      high_s[b] += high_rms;
      full_s[b] += full_rms;
      cent_s[b] += centroid;
      roll_s[b] += rolloff;
      flux_s[b] += f_flux;
      hflux_s[b] += hf_flux;

      let base = b * ONNX_N_MELS;
      for m in 0..ONNX_N_MELS {
        let mut me = 0.0f32;
        for &(k, w) in &mel_fb[m] {
          me += mag[k] * w;
        }
        let ml = (10.0 * me.max(0.0) as f64).ln_1p();
        mel_s1[base + m] += ml;
        mel_s2[base + m] += ml * ml;
      }
      let c_base = b * ONNX_N_CHROMA;
      for &(k, pc) in &chroma_map {
        let m = mag[k] as f64;
        chroma_s[c_base + pc] += m * m;
      }
    }
    let bk = (rel_ms / beat_ms).floor() as usize;
    if bk < total_beats {
      bk_sum[bk] += sub_rms;
      bk_cnt[bk] += 1;
    }
  }

  let mut mel_mean = vec![0.0f64; total_bars * ONNX_N_MELS];
  let mut mel_std = vec![0.0f64; total_bars * ONNX_N_MELS];
  let mut sub_raw = vec![0.0f64; total_bars];
  let mut mid_raw = vec![0.0f64; total_bars];
  let mut high_raw = vec![0.0f64; total_bars];
  let mut full_raw = vec![0.0f64; total_bars];
  let mut cent_raw = vec![0.0f64; total_bars];
  let mut roll_raw = vec![0.0f64; total_bars];
  let mut flux_raw = vec![0.0f64; total_bars];
  let mut hflux_raw = vec![0.0f64; total_bars];
  let mut kick_min_raw = vec![0.0f64; total_bars];
  let mut kick_cv = vec![0.0f64; total_bars];

  for b in 0..total_bars {
    if bar_cnt[b] > 0 {
      let c = bar_cnt[b] as f64;
      sub_raw[b] = sub_s[b] / c;
      mid_raw[b] = mid_s[b] / c;
      high_raw[b] = high_s[b] / c;
      full_raw[b] = full_s[b] / c;
      cent_raw[b] = cent_s[b] / c;
      roll_raw[b] = roll_s[b] / c;
      flux_raw[b] = flux_s[b] / c;
      hflux_raw[b] = hflux_s[b] / c;

      let base = b * ONNX_N_MELS;
      for m in 0..ONNX_N_MELS {
        let mu = mel_s1[base + m] / c;
        let var = (mel_s2[base + m] / c - mu * mu).max(0.0);
        mel_mean[base + m] = mu;
        mel_std[base + m] = var.sqrt();
      }
    }

    let mut vals = [0.0f64; 4];
    let mut sum = 0.0f64;
    let mut min_v = f64::INFINITY;
    for k in 0..4 {
      let idx = b * 4 + k;
      let v = if bk_cnt[idx] > 0 {
        bk_sum[idx] / bk_cnt[idx] as f64
      } else {
        0.0
      };
      vals[k] = v;
      sum += v;
      if v < min_v {
        min_v = v;
      }
    }
    let mu = sum / 4.0;
    let mut var = 0.0f64;
    for v in vals {
      let d = v - mu;
      var += d * d;
    }
    kick_min_raw[b] = if min_v.is_finite() { min_v } else { 0.0 };
    kick_cv[b] = ((var / 4.0).sqrt() / (mu + 1e-6)).clamp(0.0, 2.0);
  }

  zscore_clip_matrix(&mut mel_mean, total_bars, ONNX_N_MELS, 4.0);
  zscore_clip_matrix(&mut mel_std, total_bars, ONNX_N_MELS, 4.0);

  let norm_p85 = |raw: &[f64]| -> Vec<f64> {
    let p = percentile(raw, 0.85);
    raw.iter().map(|v| (v / p).clamp(0.0, 1.6)).collect()
  };

  let sub_n = norm_p85(&sub_raw);
  let mid_n = norm_p85(&mid_raw);
  let high_n = norm_p85(&high_raw);
  let full_n = norm_p85(&full_raw);
  let kick_n = norm_p85(&kick_min_raw);
  let cent_n = norm_p85(&cent_raw);
  let roll_n = norm_p85(&roll_raw);
  let flux_n = norm_p85(&flux_raw);
  let hflux_n = norm_p85(&hflux_raw);
  let mut chroma_p = vec![0.0f64; total_bars * ONNX_N_CHROMA];
  let mut chroma_ent = vec![0.0f64; total_bars];
  let ln12 = (ONNX_N_CHROMA as f64).ln();
  for b in 0..total_bars {
    let base = b * ONNX_N_CHROMA;
    let mut c_sum = 0.0f64;
    if bar_cnt[b] > 0 {
      let inv_c = 1.0 / bar_cnt[b] as f64;
      for pc in 0..ONNX_N_CHROMA {
        let v = chroma_s[base + pc] * inv_c;
        chroma_p[base + pc] = v;
        c_sum += v;
      }
    }
    let denom_c = c_sum.max(1e-12);
    let mut ent = 0.0f64;
    for pc in 0..ONNX_N_CHROMA {
      let p = chroma_p[base + pc] / denom_c;
      chroma_p[base + pc] = p;
      ent -= p * p.max(1e-12).ln();
    }
    chroma_ent[b] = (ent / ln12).clamp(0.0, 1.0);
  }

  let dur_norm = (duration_sec / 360.0).clamp(0.0, 2.0);
  let denom = (total_bars.saturating_sub(1)).max(1) as f64;

  // Мультимасштабная дельта/новизна (w = 4, 8, 16) + SSM 8-bar cosine dissimilarity
  let mut deltas = vec![0.0f64; total_bars * 7];
  for b in 0..total_bars {
    for (wi, &w) in [4usize, 8, 16].iter().enumerate() {
      let l0 = b.saturating_sub(w);
      let r1 = (b + w).min(total_bars);
      let mut lv = [0.0f64; 6];
      let mut rv = [0.0f64; 6];
      if b > l0 {
        let inv = 1.0 / (b - l0) as f64;
        for q in l0..b {
          lv[0] += sub_n[q];
          lv[1] += mid_n[q];
          lv[2] += high_n[q];
          lv[3] += full_n[q];
          lv[4] += cent_n[q];
          lv[5] += flux_n[q];
        }
        for v in &mut lv {
          *v *= inv;
        }
      } else {
        lv = [sub_n[0], mid_n[0], high_n[0], full_n[0], cent_n[0], flux_n[0]];
      }
      if r1 > b {
        let inv = 1.0 / (r1 - b) as f64;
        for q in b..r1 {
          rv[0] += sub_n[q];
          rv[1] += mid_n[q];
          rv[2] += high_n[q];
          rv[3] += full_n[q];
          rv[4] += cent_n[q];
          rv[5] += flux_n[q];
        }
        for v in &mut rv {
          *v *= inv;
        }
      } else {
        let last = total_bars - 1;
        rv = [sub_n[last], mid_n[last], high_n[last], full_n[last], cent_n[last], flux_n[last]];
      }
      let mut sq = 0.0f64;
      for k in 0..6 {
        let d = rv[k] - lv[k];
        sq += d * d;
      }
      deltas[b * 7 + wi] = (rv[3] - lv[3]).clamp(-1.6, 1.6);
      deltas[b * 7 + 3 + wi] = sq.sqrt().clamp(0.0, 3.0);
    }

    // SSM 8-bar cosine dissimilarity на [mel_mean(32), chroma_p(12)]
    let l0 = b.saturating_sub(8);
    let r1 = (b + 8).min(total_bars);
    let mut dot = 0.0f64;
    let mut nl = 0.0f64;
    let mut nr = 0.0f64;
    for k in 0..(ONNX_N_MELS + ONNX_N_CHROMA) {
      let lv = if b > l0 {
        let mut s = 0.0f64;
        for q in l0..b {
          s += if k < ONNX_N_MELS {
            mel_mean[q * ONNX_N_MELS + k]
          } else {
            chroma_p[q * ONNX_N_CHROMA + (k - ONNX_N_MELS)]
          };
        }
        s / (b - l0) as f64
      } else if k < ONNX_N_MELS {
        mel_mean[k]
      } else {
        chroma_p[k - ONNX_N_MELS]
      };
      let rv = if r1 > b {
        let mut s = 0.0f64;
        for q in b..r1 {
          s += if k < ONNX_N_MELS {
            mel_mean[q * ONNX_N_MELS + k]
          } else {
            chroma_p[q * ONNX_N_CHROMA + (k - ONNX_N_MELS)]
          };
        }
        s / (r1 - b) as f64
      } else {
        let last = total_bars - 1;
        if k < ONNX_N_MELS {
          mel_mean[last * ONNX_N_MELS + k]
        } else {
          chroma_p[last * ONNX_N_CHROMA + (k - ONNX_N_MELS)]
        }
      };
      dot += lv * rv;
      nl += lv * lv;
      nr += rv * rv;
    }
    let cos_sim = dot / (nl.sqrt() * nr.sqrt()).max(1e-8);
    deltas[b * 7 + 6] = (1.0 - cos_sim).clamp(0.0, 2.0);
  }

  let mut out = Vec::with_capacity(total_bars * ONNX_IN_DIM);
  for b in 0..total_bars {
    let base = b * ONNX_N_MELS;
    for m in 0..ONNX_N_MELS {
      out.push(mel_mean[base + m] as f32);
    }
    for m in 0..ONNX_N_MELS {
      out.push(mel_std[base + m] as f32);
    }
    let c_base = b * ONNX_N_CHROMA;
    for pc in 0..ONNX_N_CHROMA {
      out.push(chroma_p[c_base + pc] as f32);
    }
    out.push(chroma_ent[b] as f32);
    out.push(sub_n[b] as f32);
    out.push(mid_n[b] as f32);
    out.push(high_n[b] as f32);
    out.push(full_n[b] as f32);
    out.push(kick_n[b] as f32);
    out.push(cent_n[b] as f32);
    out.push(roll_n[b] as f32);
    out.push(flux_n[b] as f32);
    out.push(kick_cv[b] as f32);
    out.push(hflux_n[b] as f32);
    out.push((b as f64 / denom) as f32);
    out.push(dur_norm as f32);
    for d in 0..7 {
      out.push(deltas[b * 7 + d] as f32);
    }
  }

  Some((out, sub_n, mid_n, high_n, full_n))
}

fn sigmoid_f32(x: f32) -> f32 {
  let c = x.clamp(-40.0, 40.0);
  1.0 / (1.0 + (-c).exp())
}

fn softmax_6(logits: &[f32]) -> [f32; ONNX_NUM_CLASSES] {
  let mut max_v = f32::NEG_INFINITY;
  for &v in logits.iter().take(ONNX_NUM_CLASSES) {
    if v > max_v {
      max_v = v;
    }
  }
  let mut out = [0.0f32; ONNX_NUM_CLASSES];
  let mut sum = 0.0f32;
  for i in 0..ONNX_NUM_CLASSES {
    let e = (logits[i] - max_v).exp();
    out[i] = e;
    sum += e;
  }
  let inv = if sum > 1e-12 { 1.0 / sum } else { 0.0 };
  for v in &mut out {
    *v *= inv;
  }
  out
}

/// Инференс `structure_club.onnx` (чистый Rust `tract-onnx`) с декодированием границ и клубных секций.
fn detect_club_sections_onnx(
  samples: &[f32],
  sr: u32,
  bpm: f64,
  first_beat_ms: f64,
  duration_ms: f64,
) -> Option<Vec<TrackSection>> {
  let plan = get_onnx_model()?;
  let bar_ms = 240_000.0 / bpm;
  let first_beat = first_beat_ms.max(0.0);
  let total_bars = ((duration_ms - first_beat).max(0.0) / bar_ms).floor() as usize;
  if total_bars < 12 {
    return None;
  }

  let (flat_features, sub_n, mid_n, high_n, full_n) =
    extract_bar_features_onnx(samples, sr, bpm, first_beat, total_bars)?;

  let input: Tensor = tract_ndarray::Array3::from_shape_vec(
    (1, total_bars, ONNX_IN_DIM),
    flat_features,
  )
  .ok()?
  .into();

  let outputs = plan.run(tvec!(input.into())).ok()?;
  let b_view = outputs[0].to_plain_array_view::<f32>().ok()?;
  let c_view = outputs[1].to_plain_array_view::<f32>().ok()?;
  let b_data = b_view.as_slice()?;
  let c_data = c_view.as_slice()?;
  if b_data.len() < total_bars || c_data.len() < total_bars * ONNX_NUM_CLASSES {
    return None;
  }

  let b_probs: Vec<f32> = (0..total_bars).map(|b| sigmoid_f32(b_data[b])).collect();
  // Нативные 6 классов модели v2: [0: intro, 1: breakdown, 2: buildup, 3: drop, 4: outro, 5: groove]
  // Позиционные приоры: intro не бывает после 35% трека, outro — раньше 60%.
  let p6: Vec<[f64; 6]> = (0..total_bars)
    .map(|b| {
      let raw = softmax_6(&c_data[b * ONNX_NUM_CLASSES..(b + 1) * ONNX_NUM_CLASSES]);
      let mut p = [
        raw[0] as f64,
        raw[1] as f64,
        raw[2] as f64,
        raw[3] as f64,
        raw[4] as f64,
        raw[5] as f64,
      ];
      let pos = b as f64 / total_bars as f64;
      if pos > 0.35 {
        p[1] += p[0];
        p[0] = 0.0;
      }
      if pos < 0.60 {
        p[1] += p[4];
        p[4] = 0.0;
      }
      p
    })
    .collect();

  let _ = (&sub_n, &mid_n, &high_n);

  // Кандидатные границы: 0, total_bars, локальные пики b_probs >= 0.45 и 4-тактовая сетка.
  let mut strong_peaks: Vec<usize> = Vec::new();
  for b in ONNX_MIN_BARS..total_bars.saturating_sub(ONNX_MIN_BARS) {
    if b_probs[b] >= 0.45 && b_probs[b] >= b_probs[b - 1] && b_probs[b] >= b_probs[b + 1] {
      strong_peaks.push(b);
    }
  }
  let mut cuts: Vec<usize> = Vec::with_capacity(strong_peaks.len() + total_bars / 4 + 2);
  cuts.push(0);
  cuts.extend(strong_peaks.iter().copied());
  let mut g = ONNX_MIN_BARS;
  while g + ONNX_MIN_BARS <= total_bars {
    if !strong_peaks.iter().any(|&pk| pk.abs_diff(g) < 2) {
      cuts.push(g);
    }
    g += 4;
  }
  cuts.push(total_bars);
  cuts.sort_unstable();
  cuts.dedup();

  let mut pref = vec![[0.0f64; 6]; total_bars + 1];
  for b in 0..total_bars {
    for k in 0..6 {
      pref[b + 1][k] = pref[b][k] + p6[b][k].max(1e-4).ln();
    }
  }

  let m = cuts.len();
  let mut dp = vec![[f64::NEG_INFINITY; 6]; m];
  let mut prev_c = vec![[0usize; 6]; m];
  let mut prev_k = vec![[0usize; 6]; m];

  for i in 1..m {
    let e = cuts[i];
    if e < ONNX_MIN_BARS || e > 64 {
      continue;
    }
    for k in 0..6 {
      dp[i][k] = pref[e][k] - pref[0][k];
      prev_c[i][k] = 0;
      prev_k[i][k] = k;
    }
  }

  for i in 1..m {
    let e = cuts[i];
    for j in 1..i {
      let s = cuts[j];
      let bar_len = e - s;
      if bar_len < ONNX_MIN_BARS || bar_len > 64 {
        continue;
      }
      let lo = s.saturating_sub(1);
      let hi = (s + 1).min(total_bars - 1);
      let mut local_b = 0.0f64;
      for q in lo..=hi {
        local_b = local_b.max(b_probs[q] as f64);
      }
      let cut_bonus = 2.6 * local_b - 2.0;

      for k in 0..6 {
        let emit = pref[e][k] - pref[s][k];
        let mut best_val = dp[i][k];
        let mut best_j = prev_c[i][k];
        let mut best_pk = prev_k[i][k];

        for pk in 0..6 {
          let prev_score = dp[j][pk];
          if !prev_score.is_finite() {
            continue;
          }
          if k == 0 && pk != 0 {
            continue;
          }
          if pk == 4 && k != 4 {
            continue;
          }
          let trans_bonus = if pk == 2 && k == 3 { 0.5 } else { 0.0 };
          let cand = prev_score + emit + cut_bonus + trans_bonus;
          if cand > best_val {
            best_val = cand;
            best_j = j;
            best_pk = pk;
          }
        }
        dp[i][k] = best_val;
        prev_c[i][k] = best_j;
        prev_k[i][k] = best_pk;
      }
    }
  }

  let last = m - 1;
  let mut cur_k = 0usize;
  let mut best_end = f64::NEG_INFINITY;
  for k in 0..6 {
    if dp[last][k] > best_end {
      best_end = dp[last][k];
      cur_k = k;
    }
  }
  if !best_end.is_finite() {
    return None;
  }

  let mut raw_segs: Vec<(usize, usize, usize)> = Vec::new();
  let mut cur_i = last;
  while cur_i > 0 {
    let j = prev_c[cur_i][cur_k];
    let pk = prev_k[cur_i][cur_k];
    raw_segs.push((cuts[j], cuts[cur_i], cur_k));
    cur_i = j;
    cur_k = pk;
  }
  raw_segs.reverse();

  let mut merged: Vec<TrackSection> = Vec::new();
  for (s, e, best_k) in raw_segs {
    if e <= s {
      continue;
    }
    let bars = e - s;
    let kind = match best_k {
      0 => KIND_INTRO,
      1 => KIND_BREAKDOWN,
      2 => KIND_BUILDUP,
      3 => KIND_DROP,
      4 => KIND_OUTRO,
      5 => KIND_GROOVE,
      _ => KIND_GROOVE,
    };
    let seg_full = mean_range(&full_n, s, e);
    let start_ms = (first_beat + s as f64 * bar_ms).min(duration_ms);
    let end_ms = (first_beat + e as f64 * bar_ms).min(duration_ms);
    let energy = seg_full.clamp(0.0, 1.0) as f32;

    if let Some(last) = merged.last_mut() {
      let capped = matches!(kind, KIND_DROP | KIND_GROOVE);
      if last.kind == kind && (!capped || last.bars + bars <= 32) {
        let total = (last.bars + bars).max(1) as f32;
        last.energy = (last.energy * last.bars as f32 + energy * bars as f32) / total;
        last.bars += bars;
        last.end_ms = (end_ms * 10.0).round() / 10.0;
        continue;
      }
    }
    merged.push(TrackSection {
      kind: kind.to_string(),
      start_ms: (start_ms * 10.0).round() / 10.0,
      end_ms: (end_ms * 10.0).round() / 10.0,
      start_bar: s,
      bars,
      energy,
    });
  }

  (!merged.is_empty()).then_some(merged)
}

const KIND_INTRO: &str = "intro";
const KIND_BREAKDOWN: &str = "breakdown";
const KIND_BUILDUP: &str = "buildup";
const KIND_DROP: &str = "drop";
const KIND_GROOVE: &str = "groove";
const KIND_OUTRO: &str = "outro";

/// Устойчивость бочки по долям: min(четвертьтактовый sub) — низкий у ломаных
/// и «безбочечных» секций. Возвращает `(mean_by_bar, kick_min_by_bar)`.
fn beat_kick_stats(
  sub_env: &[f64],
  frame_rate: f64,
  first_beat_ms: f64,
  beat_ms: f64,
  total_bars: usize,
) -> (Vec<f64>, Vec<f64>) {
  let beats = total_bars * 4;
  let mut sum = vec![0.0f64; beats];
  let mut cnt = vec![0usize; beats];
  if !frame_rate.is_finite() || frame_rate <= 0.0 || beat_ms <= 0.0 {
    return (vec![0.0; total_bars], vec![0.0; total_bars]);
  }
  for (f, &v) in sub_env.iter().enumerate() {
    let t_ms = (f as f64 / frame_rate) * 1000.0;
    if t_ms < first_beat_ms {
      continue;
    }
    let bk = ((t_ms - first_beat_ms) / beat_ms).floor() as usize;
    if bk < beats {
      sum[bk] += v;
      cnt[bk] += 1;
    }
  }
  let mut mean = vec![0.0f64; beats];
  for k in 0..beats {
    if cnt[k] > 0 {
      mean[k] = sum[k] / cnt[k] as f64;
    }
  }
  let mut bar_mean = vec![0.0f64; total_bars];
  let mut kick_min = vec![0.0f64; total_bars];
  for b in 0..total_bars {
    let mut total = 0.0;
    let mut min = f64::INFINITY;
    for k in 0..4 {
      let v = mean[b * 4 + k];
      total += v;
      if v < min {
        min = v;
      }
    }
    bar_mean[b] = total / 4.0;
    kick_min[b] = if min.is_finite() { min } else { 0.0 };
  }
  (bar_mean, kick_min)
}

/// Поспектральные (FFT) признаки по тактам: centroid, rolloff85, spectral flux.
/// Шаг — 1/8 доли, окно 2048 (Ханн), диапазон 30 Гц–12 кГц.
fn bar_spectral_features(
  samples: &[f32],
  sr: u32,
  total_bars: usize,
  bpm: f64,
  first_beat_ms: f64,
) -> (Vec<f64>, Vec<f64>, Vec<f64>) {
  const FFT_SIZE: usize = 2048;
  const FRAMES_PER_BEAT: usize = 8;
  let mut cent = vec![0.0f64; total_bars];
  let mut roll = vec![0.0f64; total_bars];
  let mut flux = vec![0.0f64; total_bars];
  if samples.len() < FFT_SIZE
    || sr == 0
    || total_bars == 0
    || !bpm.is_finite()
    || bpm <= 0.0
  {
    return (cent, roll, flux);
  }
  let beat_s = 60.0 / bpm;
  let hop = ((beat_s * f64::from(sr)) / FRAMES_PER_BEAT as f64)
    .round()
    .clamp(128.0, 4096.0) as usize;
  let bar_ms = 240_000.0 / bpm;

  let mut planner = FftPlanner::<f32>::new();
  let fft = planner.plan_fft_forward(FFT_SIZE);
  let window: Vec<f32> = (0..FFT_SIZE)
    .map(|i| 0.5 * (1.0 - (2.0 * std::f32::consts::PI * i as f32 / (FFT_SIZE - 1) as f32).cos()))
    .collect();
  let hz_per_bin = f64::from(sr) / FFT_SIZE as f64;
  let bin_lo = ((30.0 / hz_per_bin).floor() as usize).max(1);
  let bin_hi = ((12_000.0 / hz_per_bin).ceil() as usize).min(FFT_SIZE / 2 - 1);
  let n_bins = bin_hi - bin_lo + 1;

  let mut buf = vec![Complex::new(0.0f32, 0.0f32); FFT_SIZE];
  let mut prev_norm = vec![0.0f64; n_bins];
  let mut cur_norm = vec![0.0f64; n_bins];
  let mut cent_sum = vec![0.0f64; total_bars];
  let mut roll_sum = vec![0.0f64; total_bars];
  let mut flux_sum = vec![0.0f64; total_bars];
  let mut bar_cnt = vec![0usize; total_bars];

  let mut pos = 0usize;
  while pos + FFT_SIZE <= samples.len() {
    for i in 0..FFT_SIZE {
      buf[i] = Complex::new(samples[pos + i] * window[i], 0.0);
    }
    fft.process(&mut buf);

    let mut total_mag = 0.0f64;
    let mut weighted = 0.0f64;
    let mut energy = 0.0f64;
    let mut mags = Vec::with_capacity(n_bins);
    for k in bin_lo..=bin_hi {
      let m = (buf[k].re * buf[k].re + buf[k].im * buf[k].im).sqrt() as f64;
      mags.push(m);
      total_mag += m;
      weighted += m * (k as f64 * hz_per_bin);
      energy += m * m;
    }
    let centroid = if total_mag > 1e-9 {
      weighted / total_mag
    } else {
      0.0
    };
    let mut acc = 0.0f64;
    let mut cutoff = 0.0f64;
    let target = total_mag * 0.85;
    for (j, &m) in mags.iter().enumerate() {
      acc += m;
      if total_mag > 1e-9 && acc >= target {
        cutoff = (bin_lo + j) as f64 * hz_per_bin;
        break;
      }
    }
    let norm = energy.sqrt().max(1e-9);
    let mut f_sum = 0.0f64;
    for (j, &m) in mags.iter().enumerate() {
      let v = m / norm;
      cur_norm[j] = v;
      let d = v - prev_norm[j];
      if d > 0.0 {
        f_sum += d;
      }
    }
    std::mem::swap(&mut prev_norm, &mut cur_norm);

    let t_ms = ((pos + FFT_SIZE / 2) as f64 / f64::from(sr)) * 1000.0;
    if t_ms >= first_beat_ms {
      let b = ((t_ms - first_beat_ms) / bar_ms).floor() as usize;
      if b < total_bars {
        cent_sum[b] += centroid;
        roll_sum[b] += cutoff;
        flux_sum[b] += f_sum;
        bar_cnt[b] += 1;
      }
    }
    pos += hop;
  }

  for b in 0..total_bars {
    if bar_cnt[b] > 0 {
      let c = bar_cnt[b] as f64;
      cent[b] = cent_sum[b] / c;
      roll[b] = roll_sum[b] / c;
      flux[b] = flux_sum[b] / c;
    }
  }
  (cent, roll, flux)
}

fn sorted(mut v: Vec<f64>) -> Vec<f64> {
  v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
  v
}

fn percentile(values: &[f64], q: f64) -> f64 {
  if values.is_empty() {
    return 1.0;
  }
  let s = sorted(values.to_vec());
  let idx = (((s.len() as f64) * q).floor() as usize).min(s.len() - 1);
  s[idx].max(1e-6)
}

fn median_of(sorted_vals: &[f64], fallback: f64) -> f64 {
  if sorted_vals.is_empty() {
    fallback
  } else {
    sorted_vals[sorted_vals.len() / 2]
  }
}

fn mean_range(v: &[f64], s: usize, e: usize) -> f64 {
  if e > s && e <= v.len() {
    v[s..e].iter().sum::<f64>() / (e - s) as f64
  } else {
    0.0
  }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
  Intro,
  Breakdown,
  Buildup,
  Drop,
  Groove,
  Outro,
}

impl Kind {
  fn as_str(self) -> &'static str {
    match self {
      Kind::Intro => KIND_INTRO,
      Kind::Breakdown => KIND_BREAKDOWN,
      Kind::Buildup => KIND_BUILDUP,
      Kind::Drop => KIND_DROP,
      Kind::Groove => KIND_GROOVE,
      Kind::Outro => KIND_OUTRO,
    }
  }
}

#[derive(Clone, Copy)]
struct Seg {
  s: usize,
  e: usize,
  sub: f64,
  mid: f64,
  high: f64,
  full: f64,
  kick: f64,
  kind: Kind,
}

struct Features {
  sub: Vec<f64>,
  mid: Vec<f64>,
  high: Vec<f64>,
  full: Vec<f64>,
  kick: Vec<f64>,
  flux: Vec<f64>,
  cent: Vec<f64>,
}


/// Клубная сегментация на тактовой сетке: сначала пробует встроенную ONNX-модель
/// `structure_club.onnx`, при ошибке или пустом результате откатывается на чистый DSP.
pub fn detect_club_sections(
  samples: &[f32],
  sr: u32,
  sub_env: &[f64],
  mid_env: &[f64],
  high_env: &[f64],
  full_env: &[f64],
  frame_rate: f64,
  bpm: f64,
  first_beat_ms: f64,
  duration_ms: f64,
) -> Vec<TrackSection> {
  if let Some(sections) =
    detect_club_sections_onnx(samples, sr, bpm, first_beat_ms, duration_ms)
  {
    return sections;
  }
  detect_club_sections_dsp(
    samples,
    sr,
    sub_env,
    mid_env,
    high_env,
    full_env,
    frame_rate,
    bpm,
    first_beat_ms,
    duration_ms,
  )
}

/// Этап 0 (fallback): чистая DSP-эвристика клубной сегментации на тактовой сетке.
pub(crate) fn detect_club_sections_dsp(
  samples: &[f32],
  sr: u32,
  sub_env: &[f64],
  mid_env: &[f64],
  high_env: &[f64],
  full_env: &[f64],
  frame_rate: f64,
  bpm: f64,
  first_beat_ms: f64,
  duration_ms: f64,
) -> Vec<TrackSection> {
  if full_env.len() < 32
    || !bpm.is_finite()
    || bpm <= 0.0
    || !frame_rate.is_finite()
    || frame_rate <= 0.0
    || duration_ms <= 0.0
  {
    return Vec::new();
  }
  let bar_ms = 240_000.0 / bpm;
  let beat_ms = 60_000.0 / bpm;
  let first_beat = first_beat_ms.max(0.0);
  let total_bars = ((duration_ms - first_beat).max(0.0) / bar_ms).floor() as usize;
  if total_bars < 12 {
    return Vec::new();
  }

  let len = full_env
    .len()
    .min(sub_env.len())
    .min(mid_env.len())
    .min(high_env.len());
  let mut acc_sub = vec![0.0f64; total_bars];
  let mut acc_mid = vec![0.0f64; total_bars];
  let mut acc_high = vec![0.0f64; total_bars];
  let mut acc_full = vec![0.0f64; total_bars];
  let mut bar_cnt = vec![0usize; total_bars];
  for f in 0..len {
    let t_ms = (f as f64 / frame_rate) * 1000.0;
    if t_ms < first_beat {
      continue;
    }
    let b = ((t_ms - first_beat) / bar_ms).floor() as usize;
    if b < total_bars {
      acc_sub[b] += sub_env[f];
      acc_mid[b] += mid_env[f];
      acc_high[b] += high_env[f];
      acc_full[b] += full_env[f];
      bar_cnt[b] += 1;
    }
  }
  for b in 0..total_bars {
    if bar_cnt[b] > 0 {
      let c = bar_cnt[b] as f64;
      acc_sub[b] /= c;
      acc_mid[b] /= c;
      acc_high[b] /= c;
      acc_full[b] /= c;
    }
  }

  let (_beat_bar_mean, kick_min) =
    beat_kick_stats(sub_env, frame_rate, first_beat, beat_ms, total_bars);
  let (cent_raw, roll_raw, flux_raw) =
    bar_spectral_features(samples, sr, total_bars, bpm, first_beat);

  // Нормировка на p85 трека — уровни становятся сопоставимы между треками.
  let norm = |raw: &[f64]| -> Vec<f64> {
    let p = percentile(raw, 0.85);
    raw.iter().map(|v| (v / p).clamp(0.0, 1.6)).collect()
  };
  let sub = norm(&acc_sub);
  let mid = norm(&acc_mid);
  let high = norm(&acc_high);
  let full = norm(&acc_full);
  let kick = norm(&kick_min);
  let flux = norm(&flux_raw);
  let cent = norm(&cent_raw);
  let roll = norm(&roll_raw);
  let f = Features {
    sub: sub.clone(),
    mid: mid.clone(),
    high: high.clone(),
    full: full.clone(),
    kick: kick.clone(),
    flux: flux.clone(),
    cent: cent.clone(),
  };

  // ===== Эталон пиковой (дроповой) части трека =====
  let mut pk_sub = Vec::new();
  let mut pk_mid = Vec::new();
  let mut pk_high = Vec::new();
  let mut pk_full = Vec::new();
  for b in 0..total_bars {
    if full[b] >= 0.82 && sub[b] >= 0.68 {
      pk_sub.push(sub[b]);
      pk_mid.push(mid[b]);
      pk_high.push(high[b]);
      pk_full.push(full[b]);
    }
  }
  let ref_sub = median_of(&sorted(pk_sub), 0.9).max(0.55);
  let ref_mid = median_of(&sorted(pk_mid), 0.8).max(0.40);
  let ref_high = median_of(&sorted(pk_high), 0.75).max(0.20);
  let ref_full = median_of(&sorted(pk_full), 0.9).max(0.65);

  let has_kick_seg = |s: &Seg| s.kick >= 0.52 * ref_sub;
  // Билдап имеет смысл только у сегмента, который реально тише/беднее дропа:
  // полноценный грув (почти как дроп) перед дропом — не билдап.
  let is_quiet_for_buildup = |s: &Seg| s.full < 0.74 * ref_full || s.mid < 0.78 * ref_mid;
  let is_drop_seg = |s: &Seg| {
    s.sub >= 0.78 * ref_sub
      && s.full >= 0.80 * ref_full
      && s.mid >= 0.78 * ref_mid
      && s.high >= 0.35 * ref_high
  };
  let is_peak_seg = |s: &Seg| is_drop_seg(s) && s.high >= 0.52 * ref_high;

  // ===== Границы фраз: novelty на 4-тактовой сетке (окно 4 такта) =====
  let num_blocks = (total_bars + 3) / 4;
  let feat_dim = 8;
  let weights = [1.35, 1.15, 0.85, 1.35, 0.75, 0.6, 0.75, 0.95];
  let vec_at = |b: usize| -> [f64; 8] {
    [
      sub[b] * weights[0],
      mid[b] * weights[1],
      high[b] * weights[2],
      full[b] * weights[3],
      cent[b] * weights[4],
      roll[b] * weights[5],
      flux[b] * weights[6],
      kick[b] * weights[7],
    ]
  };
  let mut novelty = vec![0.0f64; num_blocks];
  for j in 1..num_blocks {
    let b = j * 4;
    let left_s = b.saturating_sub(4);
    let right_e = (b + 4).min(total_bars);
    let left_n = (b - left_s).max(1) as f64;
    let right_n = (right_e - b).max(1) as f64;
    let mut l = [0.0f64; 8];
    let mut r = [0.0f64; 8];
    for x in left_s..b {
      let v = vec_at(x);
      for k in 0..feat_dim {
        l[k] += v[k];
      }
    }
    for x in b..right_e {
      let v = vec_at(x);
      for k in 0..feat_dim {
        r[k] += v[k];
      }
    }
    let mut dsq = 0.0f64;
    for k in 0..feat_dim {
      let d = l[k] / left_n - r[k] / right_n;
      dsq += d * d;
    }
    novelty[j] = dsq.sqrt();
  }
  let n_samples: Vec<f64> = novelty.iter().skip(1).copied().collect();
  let mean_nov = if n_samples.is_empty() {
    1.0
  } else {
    n_samples.iter().sum::<f64>() / n_samples.len() as f64
  };
  let med_nov = if n_samples.is_empty() {
    1.0
  } else {
    let s = sorted(n_samples.clone());
    s[s.len() / 2]
  };
  let scale = (0.55 * mean_nov + 0.45 * med_nov).max(0.05);
  let nrel = |j: usize| novelty[j] / scale;

  // DP по блокам в 4 такта: бонус за музыкальные длины (8/16/32 такта) и
  // штраф за каждый внутренний разрез; режем только реальные пики новизны.
  const BLOCKS: &[(usize, f64)] = &[
    (1, -0.55), // 4 такта
    (2, 0.05),  // 8
    (3, -0.15), // 12
    (4, 0.12),  // 16
    (6, 0.0),   // 24
    (8, 0.08),  // 32
    (12, 0.05), // 48
  ];
  let mut dp = vec![f64::NEG_INFINITY; num_blocks + 1];
  let mut prev = vec![0usize; num_blocks + 1];
  dp[0] = 0.0;
  for i in 1..=num_blocks {
    for &(len_b, bonus) in BLOCKS {
      if i < len_b {
        continue;
      }
      let j = i - len_b;
      if !dp[j].is_finite() {
        continue;
      }
      let boundary_gain = if j == 0 {
        0.0
      } else {
        let grid_bonus = if (j * 4) % 8 == 0 { 0.12 } else { 0.0 };
        nrel(j) - 1.0 + grid_bonus
      };
      let end_relax = if i == num_blocks && (len_b == 1 || len_b == 3) {
        0.35
      } else {
        0.0
      };
      let score = dp[j] + boundary_gain + bonus + end_relax;
      if score > dp[i] {
        dp[i] = score;
        prev[i] = j;
      }
    }
  }
  let mut cuts: Vec<(usize, usize)> = Vec::new();
  let mut cur = num_blocks;
  while cur > 0 {
    let p = prev[cur];
    cuts.push((p * 4, (cur * 4).min(total_bars)));
    if p == cur {
      break;
    }
    cur = p;
  }
  cuts.reverse();
  cuts.retain(|(s, e)| e > s);
  if cuts.is_empty() {
    cuts.push((0, total_bars));
  }

  // ===== Уточнение границ фраз: DP даёт сетку кратную 4 тактам, но реальная
  // смена секции часто на 1 такт раньше/позже (или не на 4-тактовой сетке).
  // Ищем в окне ±3 такта соседнюю долю, на которой скачок признаков выражен
  // сильнее всего (с минимальным смещением), и двигаем границу только если
  // скачок там существенно сильнее, чем на исходной границе.
  {
    let step = |p: usize| -> f64 {
      if p == 0 || p >= total_bars {
        return 0.0;
      }
      let a0 = p.saturating_sub(2);
      let b1 = (p + 2).min(total_bars);
      let an = (p - a0) as f64;
      let bn = (b1 - p) as f64;
      let aa = |v: &[f64]| -> f64 { v[a0..p].iter().sum::<f64>() / an };
      let bb = |v: &[f64]| -> f64 { v[p..b1].iter().sum::<f64>() / bn };
      let wsm = [1.3, 1.0, 0.9, 1.1, 1.2];
      let s = (aa(&sub) - bb(&sub)).abs() * wsm[0]
        + (aa(&mid) - bb(&mid)).abs() * wsm[1]
        + (aa(&high) - bb(&high)).abs() * wsm[2]
        + (aa(&full) - bb(&full)).abs() * wsm[3]
        + (aa(&kick) - bb(&kick)).abs() * wsm[4];
      s
    };
    let snap_strong = 0.9f64;
    let snap_min = 4usize;
    let bnds: Vec<usize> = std::iter::once(0usize)
      .chain(cuts.iter().skip(1).map(|&(s, _)| s))
      .chain(std::iter::once(total_bars))
      .collect();
    let mut snapped: Vec<usize> = vec![0];
    for bi in 1..bnds.len().saturating_sub(1) {
      let p = bnds[bi];
      if p == 0 || p >= total_bars {
        continue;
      }
      let lo = p.saturating_sub(3).max(1);
      let hi = (p + 3).min(total_bars - 1);
      let mut best_sc = f64::NEG_INFINITY;
      let mut best_q = p;
      let mut best_v = 0.0f64;
      for q in lo..=hi {
        let v = step(q);
        let sc = v - 0.02 * (q as f64 - p as f64).abs();
        if sc > best_sc {
          best_sc = sc;
          best_q = q;
          best_v = v;
        }
      }
      let mut q = p;
      if best_v >= snap_strong && step(p) < 0.5 * best_v {
        let last = *snapped.last().unwrap_or(&0);
        if best_q >= last + snap_min && bnds[bi + 1] >= best_q + snap_min {
          q = best_q;
        }
      }
      if q > *snapped.last().unwrap_or(&0) {
        snapped.push(q);
      }
    }
    snapped.push(total_bars);
    cuts = snapped.windows(2).map(|w| (w[0], w[1])).collect();
  }

  let build_seg = |s: usize, e: usize| -> Seg {
    Seg {
      s,
      e,
      sub: mean_range(&f.sub, s, e),
      mid: mean_range(&f.mid, s, e),
      high: mean_range(&f.high, s, e),
      full: mean_range(&f.full, s, e),
      kick: mean_range(&f.kick, s, e),
      kind: Kind::Groove,
    }
  };
  let mut segs: Vec<Seg> = cuts.iter().map(|&(s, e)| build_seg(s, e)).collect();

  // ===== 1) Базовая разметка средней части =====
  for seg in segs.iter_mut() {
    seg.kind = if is_drop_seg(seg) {
      Kind::Drop
    } else if !has_kick_seg(seg) {
      Kind::Breakdown
    } else {
      Kind::Groove
    };
  }

  // ===== 2) Билдапы: только непосредственно перед дропом =====
  // Признаки: рост верха/яркости/плотности онсетов к концу сегмента или
  // срез саба/баса в последних тактах (классический фильтр-свип перед дропом).
  let tail_sub_cut = |s: usize, e: usize| -> bool {
    let len = e.saturating_sub(s);
    if len < 8 {
      return false;
    }
    let w = 4usize.min(len / 2).max(1);
    let sub_mean = mean_range(&f.sub, s, e);
    let last_sub = mean_range(&f.sub, e - w, e);
    let last_high = mean_range(&f.high, e - w, e);
    let last_cent = mean_range(&f.cent, e - w, e);
    sub_mean >= 0.45
      && last_sub < sub_mean * 0.58
      && (last_high >= 0.55 || last_cent >= 0.85)
  };
  let rising_before_split = |split: usize, e: usize| -> bool {
    let len = e.saturating_sub(split);
    if len < 2 {
      return false;
    }
    let head_s = split.saturating_sub(len);
    let head_len = (split - head_s).max(1) as f64;
    let tail_len = len as f64;
    let h_high = mean_range(&f.high, head_s, split);
    let t_high = mean_range(&f.high, split, e);
    let h_flux = mean_range(&f.flux, head_s, split);
    let t_flux = mean_range(&f.flux, split, e);
    let h_cent = mean_range(&f.cent, head_s, split);
    let t_cent = mean_range(&f.cent, split, e);
    let h_full = mean_range(&f.full, head_s, split);
    let t_full = mean_range(&f.full, split, e);
    // учитываем разную длину половин
    let _ = (head_len, tail_len);
    let tonal_growth = t_high > h_high * 1.10 + 0.02
      || t_cent > h_cent * 1.06 + 0.02
      || t_full > h_full * 1.10 + 0.02;
    // Flux у границы фразы «протекает» из дропа — допускаем его как признак
    // только на фоне роста яркости/саба, а не сам по себе.
    let flux_growth = t_flux > h_flux * 1.15 + 0.02
      && (t_high > h_high * 1.05 + 0.01 || t_cent > h_cent * 1.05 + 0.01);
    tonal_growth || flux_growth
  };

  let mut out: Vec<Seg> = Vec::with_capacity(segs.len() + 8);
  for i in 0..segs.len() {
    let seg = segs[i];
    let next_drop = i + 1 < segs.len() && segs[i + 1].kind == Kind::Drop;
    if !next_drop {
      out.push(seg);
      continue;
    }
    let len = seg.e - seg.s;
    let quiet = is_quiet_for_buildup(&seg);
    match seg.kind {
      Kind::Breakdown => {
        // Сначала проверяем хвост как отдельный билдап: 8 тактов для длинных
        // брейкдаунов, 4 такта для 8-тактовых.
        if len >= 12 {
          let split = seg.e - 8;
          if split > seg.s + 3 && (tail_sub_cut(split, seg.e) || (quiet && rising_before_split(split, seg.e))) {
            let mut head = build_seg(seg.s, split);
            head.kind = Kind::Breakdown;
            let mut tail = build_seg(split, seg.e);
            tail.kind = Kind::Buildup;
            out.push(head);
            out.push(tail);
            continue;
          }
        }
        if len >= 8 {
          let split = seg.e - 4;
          if split > seg.s && (tail_sub_cut(split, seg.e) || (quiet && rising_before_split(split, seg.e))) {
            let mut head = build_seg(seg.s, split);
            head.kind = Kind::Breakdown;
            let mut tail = build_seg(split, seg.e);
            tail.kind = Kind::Buildup;
            out.push(head);
            out.push(tail);
            continue;
          }
        } else if len >= 4 {
          // Короткий 4-тактовый брейк: целиком билдап, если к концу растёт.
          let split = seg.s + len / 2;
          if quiet && rising_before_split(split, seg.e) {
            let mut b = build_seg(seg.s, seg.e);
            b.kind = Kind::Buildup;
            out.push(b);
            continue;
          }
        }
        // Длинный брейкдаун без явного роста в последних 8 тактах:
        // если рост есть по всему сегменту (вторая половина громче/ярче), тоже билдап.
        if len >= 8 {
          let split = seg.s + len / 2;
          let rising = quiet && rising_before_split(split, seg.e);
          // Не превращаем короткую паузу между дропами в билдап без роста.
          if rising && len <= 12 {
            let mut b = build_seg(seg.s, seg.e);
            b.kind = Kind::Buildup;
            out.push(b);
            continue;
          }
        }
        out.push(seg);
      }
      Kind::Groove => {
        let split = seg.e.saturating_sub(4.min(len / 2).max(1));
        let cut = tail_sub_cut(seg.s, seg.e);
        let rise = len >= 8
          && (tail_sub_cut(split, seg.e) || (quiet && rising_before_split(split, seg.e)));
        if cut && len <= 16 {
          let mut b = build_seg(seg.s, seg.e);
          b.kind = Kind::Buildup;
          out.push(b);
        } else if rise && len >= 8 {
          let split = if len >= 12 { seg.e - 8 } else { seg.e - 4 };
          if split > seg.s {
            let mut head = build_seg(seg.s, split);
            head.kind = Kind::Groove;
            let mut tail = build_seg(split, seg.e);
            tail.kind = Kind::Buildup;
            out.push(head);
            out.push(tail);
          } else {
            out.push(seg);
          }
        } else {
          out.push(seg);
        }
      }
      _ => out.push(seg),
    }
  }
  segs = out;

  // ===== 3) Интро: ведущие не-дроповые сегменты до первого дропа/билдапа =====
  let mut intro_end = 0usize;
  for i in 0..segs.len() {
    if i + 1 >= segs.len() && segs.len() > 1 {
      break;
    }
    let s = segs[i];
    let stripped = s.mid < ref_mid * 0.78 || s.high < ref_high * 0.50;
    if s.kind == Kind::Buildup || is_peak_seg(&s) || (is_drop_seg(&s) && !stripped) {
      break;
    }
    if (s.e as f64) > total_bars as f64 * 0.45 {
      break;
    }
    let cap = if stripped { 64 } else { 32 };
    if s.e > cap {
      break;
    }
    intro_end = i + 1;
  }
  if intro_end == 0 && !segs.is_empty() {
    let first = segs[0];
    if first.kind != Kind::Drop && first.kind != Kind::Buildup {
      intro_end = 1;
    }
  }
  for s in segs.iter_mut().take(intro_end) {
    s.kind = Kind::Intro;
  }

  // ===== 4) Аутро: хвостовые не-дроповые сегменты после последнего дропа =====
  let mut outro_start = segs.len();
  if segs.len() >= 2 {
    let last_end = segs[segs.len() - 1].e;
    for i in (intro_end..segs.len()).rev() {
      let s = segs[i];
      if i == segs.len() - 1 {
        // последний сегмент не может быть дропом, иначе это резкий финал дропом
        if s.kind == Kind::Drop {
          break;
        }
      }
      if s.kind == Kind::Drop || s.kind == Kind::Buildup {
        break;
      }
      if (s.s as f64) < total_bars as f64 * 0.55 && i + 1 < segs.len() {
        break;
      }
      let stripped = s.mid < ref_mid * 0.78 || s.high < ref_high * 0.50;
      let cap = if stripped { 64 } else { 32 };
      if last_end - s.s > cap {
        break;
      }
      outro_start = i;
    }
    if outro_start == segs.len() {
      let last = segs[segs.len() - 1];
      if last.kind != Kind::Drop && last.kind != Kind::Buildup {
        outro_start = segs.len() - 1;
      }
    }
  }
  for s in segs.iter_mut().skip(outro_start) {
    s.kind = Kind::Outro;
  }

  // Хвостовая доводка: короткий DJ-выход (например, 4 такта фейда) растягиваем
  // до 12 тактов за счёт конца предыдущего дропа/грува — так делали и раньше,
  // иначе у монотонных треков аутро выглядит как «ничего».
  if let Some(last) = segs.last().copied() {
    if last.kind == Kind::Outro && last.e - last.s < 8 && segs.len() >= 2 {
      let pi = segs.len() - 2;
      let prev = segs[pi];
      if matches!(prev.kind, Kind::Drop | Kind::Groove) {
        let need = 12usize.saturating_sub(last.e - last.s);
        let bail = ((need + 3) / 4) * 4;
        let max_take = (prev.e - prev.s).saturating_sub(4);
        let take = bail.min(max_take);
        if take >= 4 {
          segs[pi].e -= take;
          let ns = segs[pi].e;
          let mut tail = build_seg(ns, last.e);
          tail.kind = Kind::Outro;
          *segs.last_mut().unwrap() = tail;
        }
      }
    }
  }

  // ===== 5) Склейка соседних однотипных секций =====
  // Дропы и грувы режем максимум по 32 такта (квадраты для DJ), остальное
  // склеиваем полностью.
  let mut merged: Vec<TrackSection> = Vec::new();
  for seg in segs {
    let start_ms = (first_beat + seg.s as f64 * bar_ms).min(duration_ms);
    let end_ms = (first_beat + seg.e as f64 * bar_ms).min(duration_ms);
    let bars = seg.e - seg.s;
    let energy = seg.full.clamp(0.0, 1.0) as f32;
    let kind = seg.kind.as_str();
    if let Some(last) = merged.last_mut() {
      let capped = matches!(kind, KIND_DROP | KIND_GROOVE);
      if last.kind == kind && (!capped || last.bars + bars <= 32) {
        let total = (last.bars + bars).max(1) as f32;
        last.energy = (last.energy * last.bars as f32 + energy * bars as f32) / total;
        last.bars += bars;
        last.end_ms = (end_ms * 10.0).round() / 10.0;
        continue;
      }
    }
    merged.push(TrackSection {
      kind: kind.to_string(),
      start_ms: (start_ms * 10.0).round() / 10.0,
      end_ms: (end_ms * 10.0).round() / 10.0,
      start_bar: seg.s,
      bars,
      energy,
    });
  }
  merged
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn onnx_model_loads_and_infers_club_taxonomy() {
    let sr = 22_050u32;
    let bpm = 126.0;
    let total_bars = 64usize;
    let bar_sec = 240.0 / bpm;
    let duration_sec = total_bars as f64 * bar_sec;
    let n_samples = (duration_sec * sr as f64).ceil() as usize;
    let mut samples = vec![0.0f32; n_samples];

    // Простой синтетический клубный сигнал: интро -> дроп -> брейкдаун -> дроп -> аутро
    for i in 0..n_samples {
      let t = i as f32 / sr as f32;
      let bar = (t as f64 / bar_sec).floor() as usize;
      let gain = match bar {
        0..=7 => 0.25,
        8..=31 => 0.90,
        32..=39 => 0.30,
        40..=55 => 0.95,
        _ => 0.25,
      };
      let kick_phase = (t * (bpm as f32 / 60.0)).fract();
      let kick = (2.0 * std::f32::consts::PI * 58.0 * t).sin() * (-8.0 * kick_phase).exp();
      let pad = (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.25;
      samples[i] = (kick * 0.7 + pad) * gain;
    }

    let sections =
      detect_club_sections_onnx(&samples, sr, bpm, 0.0, duration_sec * 1000.0)
        .expect("ONNX session should initialize and return sections");
    assert!(!sections.is_empty(), "expected non-empty sections");

    let mut prev_end = 0.0;
    for s in &sections {
      assert!(
        matches!(
          s.kind.as_str(),
          KIND_INTRO | KIND_BREAKDOWN | KIND_BUILDUP | KIND_DROP | KIND_GROOVE | KIND_OUTRO
        ),
        "unexpected section kind: {}",
        s.kind
      );
      assert!(s.start_ms >= prev_end - 0.5, "non-monotonic start_ms");
      assert!(s.end_ms > s.start_ms, "empty section range");
      if s.kind == KIND_INTRO {
        assert!(
          s.start_bar as f64 / total_bars as f64 <= 0.35,
          "intro must not appear after 35% of track: {s:?}"
        );
      }
      if s.kind == KIND_OUTRO {
        assert!(
          (s.start_bar + s.bars) as f64 / total_bars as f64 >= 0.60,
          "outro must not appear before 60% of track: {s:?}"
        );
      }
      prev_end = s.end_ms;
    }
  }
}

