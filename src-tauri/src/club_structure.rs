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


/// Этап 0: клубная сегментация на тактовой сетке.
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

