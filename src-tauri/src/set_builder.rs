//! Интеллектуальная сборка сета и диагностика переходов.
//!
//! Оценка перехода T(A → B) асимметрична (учитывает направление энергии,
//! интро/аутро, Camelot +1/−1/A↔B/+7, нелинейный гейт по темпу с half/double,
//! косинусное сходство 32-мерного отпечатка грува, жанр и штраф за одного артиста).
//! Оптимизация:
//! - N ≤ 16: точный Held-Karp (DP по подмножествам) с учётом дуги энергии.
//! - N > 16: Beam Search (ширина 24) + Or-Opt (1..3) / Swap + Simulated Annealing.

use crate::analysis::{analysis_dir, load_analysis_lenient, TrackFeatures};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetTrackInput {
  pub id: String,
  pub path: String,
  #[serde(default)]
  pub bpm: Option<f64>,
  #[serde(default)]
  pub camelot_key: Option<String>,
  #[serde(default)]
  pub artist: Option<String>,
  #[serde(default)]
  pub genre: Option<String>,
  #[serde(default)]
  pub rating: Option<f32>,
  #[serde(default)]
  pub duration_seconds: Option<f64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EnergyArcPreset {
  Steady,
  Warmup,
  PeakWave,
  Cooldown,
}

impl Default for EnergyArcPreset {
  fn default() -> Self {
    Self::PeakWave
  }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetBuildOptions {
  #[serde(default)]
  pub arc: EnergyArcPreset,
  #[serde(default)]
  pub lock_first: bool,
  #[serde(default)]
  pub lock_last: bool,
  #[serde(default = "default_true")]
  pub avoid_same_artist: bool,
  #[serde(default)]
  pub variants: Option<usize>,
  #[serde(default)]
  pub target_count: Option<usize>,
  #[serde(default)]
  pub target_minutes: Option<f32>,
}

fn default_true() -> bool {
  true
}

impl Default for SetBuildOptions {
  fn default() -> Self {
    Self {
      arc: EnergyArcPreset::PeakWave,
      lock_first: false,
      lock_last: false,
      avoid_same_artist: true,
      variants: Some(3),
      target_count: None,
      target_minutes: None,
    }
  }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransitionReport {
  pub from_id: String,
  pub to_id: String,
  pub score: f32,
  pub level: String,
  pub key_label: Option<String>,
  pub bpm_delta: Option<f32>,
  pub bpm_half_double: bool,
  pub energy_delta: Option<f32>,
  pub groove_sim: Option<f32>,
  #[serde(default)]
  pub timbre_sim: Option<f32>,
  #[serde(default)]
  pub mixable_score: Option<f32>,
  pub lufs_delta: Option<f32>,
  pub same_artist: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetEvaluation {
  pub transitions: Vec<TransitionReport>,
  pub average_score: f32,
  pub energy_profile: Vec<Option<f32>>,
  pub analyzed_features_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetVariant {
  pub order_ids: Vec<String>,
  pub evaluation: SetEvaluation,
  pub total_objective: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetBuildResult {
  pub variants: Vec<SetVariant>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CamelotKey {
  n: u8,
  letter: char,
}

fn parse_camelot(raw: Option<&str>) -> Option<CamelotKey> {
  let s = raw?.trim().to_ascii_uppercase();
  if s.len() < 2 || s.len() > 3 {
    return None;
  }
  let letter = s.chars().last()?;
  if letter != 'A' && letter != 'B' {
    return None;
  }
  let n: u8 = s[..s.len() - 1].parse().ok()?;
  if !(1..=12).contains(&n) {
    return None;
  }
  Some(CamelotKey { n, letter })
}

fn norm_text(raw: Option<&str>) -> Option<String> {
  let s = raw?.trim().to_lowercase();
  if s.is_empty() { None } else { Some(s) }
}

#[derive(Debug, Clone)]
struct PreparedTrack {
  input: SetTrackInput,
  bpm: Option<f64>,
  key: Option<CamelotKey>,
  artist: Option<String>,
  genre: Option<String>,
  features: Option<TrackFeatures>,
  z_timbre: Option<Vec<f32>>,
}

fn cosine_sim(a: &[f32], b: &[f32]) -> Option<f32> {
  if a.len() != b.len() || a.is_empty() {
    return None;
  }
  let mut dot = 0.0f64;
  let mut na = 0.0f64;
  let mut nb = 0.0f64;
  for (&x, &y) in a.iter().zip(b.iter()) {
    let xf = f64::from(x);
    let yf = f64::from(y);
    dot += xf * yf;
    na += xf * xf;
    nb += yf * yf;
  }
  if na <= 1e-12 || nb <= 1e-12 {
    return None;
  }
  Some((dot / (na.sqrt() * nb.sqrt())).clamp(0.0, 1.0) as f32)
}

fn score_tempo(a: Option<f64>, b: Option<f64>) -> (f32, f32, Option<f32>, bool) {
  let (Some(x), Some(y)) = (a, b) else {
    return (0.65, 1.0, None, false);
  };
  if !x.is_finite() || !y.is_finite() || x <= 0.0 || y <= 0.0 {
    return (0.65, 1.0, None, false);
  }
  let ratios = [(1.0f64, false), (2.0, true), (0.5, true)];
  let mut best_rel = f64::INFINITY;
  let mut best_signed_delta = y - x;
  let mut best_half_double = false;
  for (r, hd) in ratios {
    let target = x * r;
    let rel = (y - target).abs() / target;
    if rel < best_rel {
      best_rel = rel;
      best_signed_delta = y - target;
      best_half_double = hd;
    }
  }
  let gate = if best_rel <= 0.03 {
    1.0
  } else if best_rel <= 0.06 {
    let t = (best_rel - 0.03) / 0.03;
    1.0 - 0.28 * t
  } else if best_rel <= 0.10 {
    let t = (best_rel - 0.06) / 0.04;
    0.72 - 0.37 * t
  } else {
    0.15
  };

  let mut score = (1.0 - (best_rel / 0.08).min(1.0)) as f32;
  if best_signed_delta > 0.0 && best_rel <= 0.025 {
    score = (score + 0.04).min(1.0);
  }
  (score, gate as f32, Some((best_signed_delta * 10.0).round() as f32 / 10.0), best_half_double)
}

fn score_key(
  a: Option<CamelotKey>,
  b: Option<CamelotKey>,
  conf_a: Option<f32>,
  conf_b: Option<f32>,
) -> (f32, Option<String>) {
  let (Some(ka), Some(kb)) = (a, b) else {
    return (0.55, None);
  };
  let diff_fwd = (kb.n as i32 - ka.n as i32).rem_euclid(12);
  let (base, label) = if ka.n == kb.n && ka.letter == kb.letter {
    (1.00f32, "0")
  } else if ka.n == kb.n && ka.letter != kb.letter {
    (0.86, "A↔B")
  } else if ka.letter == kb.letter && diff_fwd == 1 {
    (0.97, "+1")
  } else if ka.letter == kb.letter && diff_fwd == 11 {
    (0.90, "-1")
  } else if ka.letter == kb.letter && diff_fwd == 2 {
    (0.78, "+2")
  } else if ka.letter == kb.letter && diff_fwd == 7 {
    (0.68, "+7")
  } else if ka.letter == kb.letter && diff_fwd == 10 {
    (0.50, "-2")
  } else {
    let ring = diff_fwd.min(12 - diff_fwd);
    let penalty = if ka.letter == kb.letter { 0.0 } else { 0.08 };
    let val: f32 = match ring {
      3 => 0.32 - penalty,
      4 => 0.24 - penalty,
      _ => 0.14 - penalty,
    };
    (val.max(0.08), "⚠")
  };

  let conf = match (conf_a, conf_b) {
    (Some(ca), Some(cb)) => ca.min(cb).clamp(0.0, 1.0),
    (Some(c), None) | (None, Some(c)) => c.clamp(0.0, 1.0),
    (None, None) => 0.85,
  };
  let blended = base * conf + 0.55 * (1.0 - conf);
  (blended, Some(label.to_string()))
}

fn z_normalize_timbre(tracks: &mut [PreparedTrack]) {
  const DIM: usize = 31;
  let mut count = 0usize;
  let mut mean = [0.0f64; DIM];
  for t in tracks.iter() {
    if let Some(f) = &t.features {
      if f.timbre_vector.len() == DIM {
        for i in 0..DIM {
          mean[i] += f64::from(f.timbre_vector[i]);
        }
        count += 1;
      }
    }
  }
  if count < 2 {
    for t in tracks.iter_mut() {
      t.z_timbre = None;
    }
    return;
  }
  let inv = 1.0 / count as f64;
  for m in &mut mean {
    *m *= inv;
  }
  let mut var = [0.0f64; DIM];
  for t in tracks.iter() {
    if let Some(f) = &t.features {
      if f.timbre_vector.len() == DIM {
        for i in 0..DIM {
          let d = f64::from(f.timbre_vector[i]) - mean[i];
          var[i] += d * d;
        }
      }
    }
  }
  let mut std_dev = [0.0f64; DIM];
  for i in 0..DIM {
    std_dev[i] = (var[i] * inv).sqrt();
  }
  for t in tracks.iter_mut() {
    if let Some(f) = &t.features {
      if f.timbre_vector.len() == DIM {
        let mut z = Vec::with_capacity(DIM);
        for i in 0..DIM {
          if std_dev[i] < 1e-6 {
            z.push(0.0);
          } else {
            z.push(((f64::from(f.timbre_vector[i]) - mean[i]) / std_dev[i]) as f32);
          }
        }
        t.z_timbre = Some(z);
        continue;
      }
    }
    t.z_timbre = None;
  }
}

fn cosine_sim_signed(a: &[f32], b: &[f32]) -> Option<f32> {
  if a.len() != b.len() || a.is_empty() {
    return None;
  }
  let mut dot = 0.0f64;
  let mut na = 0.0f64;
  let mut nb = 0.0f64;
  for (&x, &y) in a.iter().zip(b.iter()) {
    let xf = f64::from(x);
    let yf = f64::from(y);
    dot += xf * yf;
    na += xf * xf;
    nb += yf * yf;
  }
  if na <= 1e-12 || nb <= 1e-12 {
    return None;
  }
  Some(((dot / (na.sqrt() * nb.sqrt())).clamp(-1.0, 1.0) * 0.5 + 0.5) as f32)
}

fn score_transition(a: &PreparedTrack, b: &PreparedTrack, avoid_same_artist: bool) -> TransitionReport {
  let (tempo_score, tempo_gate, bpm_delta, bpm_half_double) = score_tempo(a.bpm, b.bpm);
  let conf_a = a.features.as_ref().and_then(|f| f.key_confidence);
  let conf_b = b.features.as_ref().and_then(|f| f.key_confidence);
  let (key_score, key_label) = score_key(a.key, b.key, conf_a, conf_b);

  let (energy_score, energy_delta, lufs_delta, groove_sim) = match (&a.features, &b.features) {
    (Some(fa), Some(fb)) => {
      let body_delta = fb.energy_body - fa.energy_body;
      let seam_smooth = (1.0 - (fa.energy_outro - fb.energy_intro).abs()).clamp(0.0, 1.0);
      let body_fit = if (-0.08..=0.18).contains(&body_delta) {
        1.0
      } else if body_delta > 0.18 {
        (1.0 - (body_delta - 0.18) * 1.8).clamp(0.15, 1.0)
      } else {
        (1.0 - (-0.08 - body_delta) * 1.4).clamp(0.20, 1.0)
      };
      let e_score = (0.55 * seam_smooth + 0.45 * body_fit).clamp(0.0, 1.0);
      let g_sim = cosine_sim(&fa.groove_fingerprint, &fb.groove_fingerprint);
      let l_delta = ((fb.lufs_integrated - fa.lufs_integrated) * 10.0).round() / 10.0;
      (e_score, Some((body_delta * 100.0).round() / 100.0), Some(l_delta), g_sim)
    }
    _ => (0.55, None, None, None),
  };

  let groove_score = groove_sim.unwrap_or(0.55);

  let timbre_sim = match (&a.z_timbre, &b.z_timbre) {
    (Some(za), Some(zb)) => cosine_sim_signed(za, zb),
    _ => None,
  };
  let timbre_score = timbre_sim.unwrap_or(0.55);

  let mixable_score = match (
    a.features.as_ref().and_then(|f| f.outro_bars),
    b.features.as_ref().and_then(|f| f.intro_bars),
  ) {
    (Some(outro), Some(intro)) => {
      let m = outro.min(intro);
      let s = if m >= 8.0 {
        1.0
      } else if m >= 4.0 {
        0.70 + (m - 4.0) / 4.0 * 0.30
      } else {
        0.35 + (m / 4.0).clamp(0.0, 1.0) * 0.35
      };
      Some((s * 100.0).round() / 100.0)
    }
    _ => None,
  };
  let mixable_val = mixable_score.unwrap_or(0.65);

  let genre_score = match (&a.genre, &b.genre) {
    (Some(ga), Some(gb)) if ga == gb => 0.85,
    (Some(_), Some(_)) => 0.45,
    _ => 0.55,
  };

  let same_artist = matches!((&a.artist, &b.artist), (Some(aa), Some(ab)) if aa == ab);
  let hard_penalty = if avoid_same_artist && same_artist { 22.0 } else { 0.0 };

  let weighted = 0.22 * key_score
    + 0.22 * tempo_score
    + 0.18 * energy_score
    + 0.16 * groove_score
    + 0.14 * timbre_score
    + 0.05 * mixable_val
    + 0.03 * genre_score;
  let score = ((weighted * tempo_gate * 100.0) - hard_penalty).clamp(0.0, 100.0);
  let rounded_score = (score * 10.0).round() / 10.0;
  let level = if rounded_score >= 72.0 {
    "good"
  } else if rounded_score >= 45.0 {
    "warn"
  } else {
    "bad"
  }
  .to_string();

  TransitionReport {
    from_id: a.input.id.clone(),
    to_id: b.input.id.clone(),
    score: rounded_score,
    level,
    key_label,
    bpm_delta,
    bpm_half_double,
    energy_delta,
    groove_sim,
    timbre_sim,
    mixable_score,
    lufs_delta,
    same_artist,
  }
}

fn target_energy(arc: EnergyArcPreset, t: f32) -> f32 {
  let t = t.clamp(0.0, 1.0);
  match arc {
    EnergyArcPreset::Steady => 0.5,
    EnergyArcPreset::Warmup => 0.20 + 0.60 * t,
    EnergyArcPreset::Cooldown => 0.85 - 0.60 * t,
    EnergyArcPreset::PeakWave => {
      let pts: &[(f32, f32)] = &[
        (0.0, 0.25),
        (0.42, 0.78),
        (0.58, 0.60),
        (0.82, 0.95),
        (1.0, 0.72),
      ];
      for w in pts.windows(2) {
        let (x0, y0) = w[0];
        let (x1, y1) = w[1];
        if t <= x1 {
          let u = ((t - x0) / (x1 - x0).max(1e-6)).clamp(0.0, 1.0);
          return y0 + (y1 - y0) * u;
        }
      }
      0.72
    }
  }
}

fn compute_normalized_energies(tracks: &[PreparedTrack]) -> (Vec<Option<f32>>, f32) {
  let raw: Vec<Option<f32>> = tracks
    .iter()
    .map(|t| t.features.as_ref().map(|f| f.energy_body))
    .collect();
  let vals: Vec<(usize, f32)> = raw
    .iter()
    .enumerate()
    .filter_map(|(i, &e)| e.map(|v| (i, v)))
    .collect();
  if vals.len() < 2 {
    return (raw, 0.0);
  }
  let mean = vals.iter().map(|&(_, v)| v).sum::<f32>() / vals.len() as f32;
  let var = vals.iter().map(|&(_, v)| (v - mean) * (v - mean)).sum::<f32>() / vals.len() as f32;
  let std_dev = var.sqrt();
  let mut sorted = vals.clone();
  sorted.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
  let mut ranked = vec![None; tracks.len()];
  let denom = (sorted.len() - 1).max(1) as f32;
  for (rank, &(idx, _)) in sorted.iter().enumerate() {
    ranked[idx] = Some(rank as f32 / denom);
  }
  (ranked, std_dev)
}

fn evaluate_order(
  order: &[usize],
  tracks: &[PreparedTrack],
  matrix: &[Vec<TransitionReport>],
) -> SetEvaluation {
  let mut transitions = Vec::with_capacity(order.len().saturating_sub(1));
  let mut sum = 0.0f32;
  for w in order.windows(2) {
    let r = matrix[w[0]][w[1]].clone();
    sum += r.score;
    transitions.push(r);
  }
  let average_score = if transitions.is_empty() {
    100.0
  } else {
    ((sum / transitions.len() as f32) * 10.0).round() / 10.0
  };
  let energy_profile = order
    .iter()
    .map(|&idx| tracks[idx].features.as_ref().map(|f| f.energy_body))
    .collect();
  let analyzed_features_count = tracks.iter().filter(|t| t.features.is_some()).count();
  SetEvaluation {
    transitions,
    average_score,
    energy_profile,
    analyzed_features_count,
  }
}

fn objective_for_order(
  order: &[usize],
  scores: &[Vec<f32>],
  arc_penalties: &[Vec<f32>],
) -> f32 {
  let mut total = 0.0f32;
  for (pos, &node) in order.iter().enumerate() {
    total -= arc_penalties[node][pos];
  }
  for w in order.windows(2) {
    total += scores[w[0]][w[1]];
  }
  total
}

fn solve_held_karp(
  n: usize,
  scores: &[Vec<f32>],
  arc_penalties: &[Vec<f32>],
  lock_first: bool,
  lock_last: bool,
) -> Vec<usize> {
  if n <= 1 {
    return (0..n).collect();
  }
  let states = 1usize << n;
  let neg_inf = f32::NEG_INFINITY;
  let mut dp = vec![vec![neg_inf; n]; states];
  let mut parent = vec![vec![usize::MAX; n]; states];

  let start_iter: Vec<usize> = if lock_first { vec![0] } else { (0..n).collect() };
  for s in start_iter {
    if lock_last && n > 1 && s == n - 1 {
      continue;
    }
    dp[1usize << s][s] = -arc_penalties[s][0];
  }

  for mask in 1..states {
    let pop = mask.count_ones() as usize;
    if pop >= n {
      continue;
    }
    for last in 0..n {
      let cur = dp[mask][last];
      if cur == neg_inf {
        continue;
      }
      for next in 0..n {
        if (mask & (1usize << next)) != 0 {
          continue;
        }
        if lock_last && pop + 1 < n && next == n - 1 {
          continue;
        }
        if lock_last && pop + 1 == n && next != n - 1 {
          continue;
        }
        let nmask = mask | (1usize << next);
        let cand = cur + scores[last][next] - arc_penalties[next][pop];
        if cand > dp[nmask][next] {
          dp[nmask][next] = cand;
          parent[nmask][next] = last;
        }
      }
    }
  }

  let full = states - 1;
  let end_iter: Vec<usize> = if lock_last { vec![n - 1] } else { (0..n).collect() };
  let mut best_end = end_iter[0];
  let mut best_val = neg_inf;
  for e in end_iter {
    if dp[full][e] > best_val {
      best_val = dp[full][e];
      best_end = e;
    }
  }

  let mut order = Vec::with_capacity(n);
  let mut mask = full;
  let mut cur = best_end;
  while cur != usize::MAX && mask != 0 {
    order.push(cur);
    let prev = parent[mask][cur];
    mask &= !(1usize << cur);
    cur = prev;
  }
  order.reverse();
  if order.len() != n {
    return (0..n).collect();
  }
  order
}

struct Lcg(u64);
impl Lcg {
  fn next_u64(&mut self) -> u64 {
    self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
    self.0
  }
  fn next_usize(&mut self, upper: usize) -> usize {
    if upper <= 1 { 0 } else { (self.next_u64() as usize) % upper }
  }
  fn next_f32(&mut self) -> f32 {
    ((self.next_u64() >> 40) as f32) / ((1u64 << 24) as f32)
  }
}

fn solve_heuristic(
  n: usize,
  scores: &[Vec<f32>],
  arc_penalties: &[Vec<f32>],
  lock_first: bool,
  lock_last: bool,
  seed: u64,
) -> Vec<usize> {
  if n <= 2 {
    return (0..n).collect();
  }
  let beam_width = 24usize;
  let start_nodes: Vec<usize> = if lock_first { vec![0] } else { (0..n).collect() };
  let mut beam: Vec<(f32, Vec<usize>, Vec<bool>)> = start_nodes
    .into_iter()
    .filter(|&s| !(lock_last && s == n - 1))
    .map(|s| {
      let mut used = vec![false; n];
      used[s] = true;
      (-arc_penalties[s][0], vec![s], used)
    })
    .collect();

  for pos in 1..n {
    let mut next_beam: Vec<(f32, Vec<usize>, Vec<bool>)> = Vec::new();
    for (val, path, used) in beam {
      let last = *path.last().unwrap();
      for cand in 0..n {
        if used[cand] {
          continue;
        }
        if lock_last && pos + 1 < n && cand == n - 1 {
          continue;
        }
        if lock_last && pos + 1 == n && cand != n - 1 {
          continue;
        }
        let mut np = path.clone();
        np.push(cand);
        let mut nu = used.clone();
        nu[cand] = true;
        let nv = val + scores[last][cand] - arc_penalties[cand][pos];
        next_beam.push((nv, np, nu));
      }
    }
    next_beam.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    next_beam.truncate(beam_width);
    beam = next_beam;
  }

  let mut order = beam
    .into_iter()
    .next()
    .map(|(_, p, _)| p)
    .unwrap_or_else(|| (0..n).collect());
  let mut best_obj = objective_for_order(&order, scores, arc_penalties);

  let lo = if lock_first { 1 } else { 0 };
  let hi = if lock_last { n - 1 } else { n };

  // Or-Opt (block sizes 1, 2, 3) + Swap local search
  let mut improved = true;
  let mut passes = 0;
  while improved && passes < 12 {
    improved = false;
    passes += 1;

    for i in lo..hi {
      for j in (i + 1)..hi {
        order.swap(i, j);
        let cand_obj = objective_for_order(&order, scores, arc_penalties);
        if cand_obj > best_obj + 1e-4 {
          best_obj = cand_obj;
          improved = true;
        } else {
          order.swap(i, j);
        }
      }
    }

    for block_len in 1..=3 {
      if hi - lo <= block_len {
        continue;
      }
      for start in lo..=(hi - block_len) {
        let mut base = order.clone();
        let block: Vec<usize> = base.drain(start..start + block_len).collect();
        let max_ins = base.len() - if lock_last { 1 } else { 0 };
        for ins in lo..=max_ins {
          if ins == start {
            continue;
          }
          let mut cand = base.clone();
          for (k, &node) in block.iter().enumerate() {
            cand.insert(ins + k, node);
          }
          let cand_obj = objective_for_order(&cand, scores, arc_penalties);
          if cand_obj > best_obj + 1e-4 {
            order = cand;
            best_obj = cand_obj;
            improved = true;
            break;
          }
        }
        if improved {
          break;
        }
      }
    }
  }

  // Simulated Annealing polish
  if hi - lo >= 3 {
    let mut rng = Lcg(seed);
    let mut cur = order.clone();
    let mut cur_obj = best_obj;
    let iters = 12_000usize;
    let span = hi - lo;
    for step in 0..iters {
      let temp = 12.0 * (1.0 - step as f32 / iters as f32).powf(2.0) + 0.05;
      let mut cand = cur.clone();
      if rng.next_f32() < 0.6 {
        let i = lo + rng.next_usize(span);
        let j = lo + rng.next_usize(span);
        if i == j {
          continue;
        }
        cand.swap(i, j);
      } else {
        let i = lo + rng.next_usize(span);
        let node = cand.remove(i);
        let j = lo + rng.next_usize(span);
        cand.insert(j, node);
      }
      let cand_obj = objective_for_order(&cand, scores, arc_penalties);
      let delta = cand_obj - cur_obj;
      if delta > 0.0 || rng.next_f32() < (delta / temp).exp() {
        cur = cand;
        cur_obj = cand_obj;
        if cur_obj > best_obj {
          best_obj = cur_obj;
          order = cur.clone();
        }
      }
    }
  }

  order
}

fn prepare_tracks_from_app(app: &AppHandle, tracks: Vec<SetTrackInput>) -> Vec<PreparedTrack> {
  let dir = analysis_dir(app).ok();
  tracks
    .into_iter()
    .map(|input| {
      let cached = dir.as_deref().and_then(|d| load_analysis_lenient(d, &input.path));
      let bpm = input
        .bpm
        .filter(|v| v.is_finite() && *v > 0.0)
        .or_else(|| cached.as_ref().map(|a| a.bpm).filter(|v| v.is_finite() && *v > 0.0));
      let key = parse_camelot(input.camelot_key.as_deref());
      let artist = norm_text(input.artist.as_deref());
      let genre = norm_text(input.genre.as_deref());
      let features = cached.and_then(|a| a.features);
      PreparedTrack {
        input,
        bpm,
        key,
        artist,
        genre,
        features,
        z_timbre: None,
      }
    })
    .collect()
}

fn determine_target_k(tracks: &[PreparedTrack], options: &SetBuildOptions) -> usize {
  let n = tracks.len();
  if n <= 2 {
    return n;
  }
  if let Some(c) = options.target_count {
    if c >= 2 && c < n {
      return c;
    }
  }
  if let Some(mins) = options.target_minutes {
    if mins.is_finite() && mins > 0.0 {
      let mut sum_sec = 0.0f64;
      let mut cnt = 0usize;
      for t in tracks {
        if let Some(d) = t.input.duration_seconds.filter(|v| v.is_finite() && *v > 20.0) {
          sum_sec += (d * 0.80).max(60.0);
          cnt += 1;
        }
      }
      let avg_sec = if cnt > 0 { sum_sec / cnt as f64 } else { 240.0 };
      let k = ((f64::from(mins) * 60.0) / avg_sec).round() as usize;
      return k.clamp(2, n);
    }
  }
  n
}

fn solve_subset_order(
  k: usize,
  tracks: &[PreparedTrack],
  scores: &[Vec<f32>],
  arc_penalties: &[Vec<f32>],
  lock_first: bool,
  lock_last: bool,
  seed: u64,
) -> Vec<usize> {
  let n = tracks.len();
  let mut selected: Vec<usize> = Vec::with_capacity(k);
  let mut used = vec![false; n];
  if lock_first {
    selected.push(0);
    used[0] = true;
  }
  if lock_last && n > 1 && !used[n - 1] && selected.len() < k {
    used[n - 1] = true;
  }
  let target_mid = if lock_last && n > 1 { k - 1 } else { k };
  while selected.len() < target_mid {
    let mut best_cand = None;
    let mut best_gain = f32::NEG_INFINITY;
    let pos = selected.len();
    for i in 0..n {
      if used[i] {
        continue;
      }
      let rating_bonus = tracks[i].input.rating.unwrap_or(0.0).clamp(0.0, 5.0) / 5.0 * 3.0;
      let edge_gain = match selected.last() {
        Some(&last) => scores[last][i],
        None => 0.0,
      };
      let gain = edge_gain - arc_penalties[i][pos.min(k - 1)] + rating_bonus;
      if gain > best_gain {
        best_gain = gain;
        best_cand = Some(i);
      }
    }
    if let Some(c) = best_cand {
      selected.push(c);
      used[c] = true;
    } else {
      break;
    }
  }
  if lock_last && n > 1 && selected.len() < k {
    selected.push(n - 1);
  }

  let sub_scores: Vec<Vec<f32>> = selected
    .iter()
    .map(|&i| selected.iter().map(|&j| scores[i][j]).collect())
    .collect();
  let sub_arc: Vec<Vec<f32>> = selected
    .iter()
    .map(|&i| (0..k).map(|p| arc_penalties[i][p]).collect())
    .collect();
  let local_order = if k <= 16 {
    solve_held_karp(k, &sub_scores, &sub_arc, lock_first, lock_last)
  } else {
    solve_heuristic(k, &sub_scores, &sub_arc, lock_first, lock_last, seed)
  };
  let mut order: Vec<usize> = local_order.into_iter().map(|li| selected[li]).collect();

  // Replace-move local search: try swapping a non-locked selected track with an unused track.
  let lo = if lock_first { 1 } else { 0 };
  let hi = if lock_last { order.len().saturating_sub(1) } else { order.len() };
  let mut cur_obj = objective_for_order(&order, scores, arc_penalties);
  for pos in lo..hi {
    let old = order[pos];
    let mut best_rep = None;
    let mut best_rep_obj = cur_obj;
    for cand in 0..n {
      if used[cand] {
        continue;
      }
      order[pos] = cand;
      let cand_obj = objective_for_order(&order, scores, arc_penalties);
      if cand_obj > best_rep_obj + 1e-3 {
        best_rep_obj = cand_obj;
        best_rep = Some(cand);
      }
    }
    if let Some(new_node) = best_rep {
      order[pos] = new_node;
      used[old] = false;
      used[new_node] = true;
      cur_obj = best_rep_obj;
    } else {
      order[pos] = old;
    }
  }
  order
}

fn build_set_internal(mut tracks: Vec<PreparedTrack>, options: &SetBuildOptions) -> SetBuildResult {
  let n = tracks.len();
  if n == 0 {
    return SetBuildResult { variants: Vec::new() };
  }
  z_normalize_timbre(&mut tracks);
  let matrix: Vec<Vec<TransitionReport>> = (0..n)
    .map(|i| {
      (0..n)
        .map(|j| score_transition(&tracks[i], &tracks[j], options.avoid_same_artist))
        .collect()
    })
    .collect();
  if n == 1 {
    let eval = evaluate_order(&[0], &tracks, &matrix);
    return SetBuildResult {
      variants: vec![SetVariant {
        order_ids: vec![tracks[0].input.id.clone()],
        evaluation: eval,
        total_objective: 100.0,
      }],
    };
  }

  let k = determine_target_k(&tracks, options);
  let (norm_energies, std_dev) = compute_normalized_energies(&tracks);
  let lambda = if options.arc == EnergyArcPreset::Steady {
    0.0
  } else {
    18.0 * (std_dev * 5.0).clamp(0.0, 1.0)
  };
  let denom = (k - 1).max(1) as f32;
  let arc_penalties: Vec<Vec<f32>> = (0..n)
    .map(|i| {
      (0..k)
        .map(|pos| match norm_energies[i] {
          Some(e) if lambda > 0.0 => lambda * (e - target_energy(options.arc, pos as f32 / denom)).abs(),
          _ => 0.0,
        })
        .collect()
    })
    .collect();

  let base_scores: Vec<Vec<f32>> = (0..n)
    .map(|i| (0..n).map(|j| matrix[i][j].score).collect())
    .collect();

  let max_variants = options.variants.unwrap_or(3).clamp(1, 3);
  let mut used_edges = vec![vec![0u32; n]; n];
  let mut variants: Vec<SetVariant> = Vec::new();
  let mut seen_orders: Vec<Vec<usize>> = Vec::new();

  for v in 0..max_variants {
    let penalized_scores: Vec<Vec<f32>> = (0..n)
      .map(|i| {
        (0..n)
          .map(|j| base_scores[i][j] - (used_edges[i][j] as f32) * 12.0)
          .collect()
      })
      .collect();

    let order = if k < n {
      solve_subset_order(
        k,
        &tracks,
        &penalized_scores,
        &arc_penalties,
        options.lock_first,
        options.lock_last,
        0x5E7_B01D_u64.wrapping_add(v as u64 * 7919),
      )
    } else if n <= 16 {
      solve_held_karp(n, &penalized_scores, &arc_penalties, options.lock_first, options.lock_last)
    } else {
      solve_heuristic(
        n,
        &penalized_scores,
        &arc_penalties,
        options.lock_first,
        options.lock_last,
        0x5E7_B01D_u64.wrapping_add(v as u64 * 7919),
      )
    };

    if seen_orders.iter().any(|prev| prev == &order) {
      continue;
    }
    for w in order.windows(2) {
      used_edges[w[0]][w[1]] += 1;
    }
    seen_orders.push(order.clone());

    let evaluation = evaluate_order(&order, &tracks, &matrix);
    let total_objective = (objective_for_order(&order, &base_scores, &arc_penalties) * 10.0).round() / 10.0;
    let order_ids = order.iter().map(|&idx| tracks[idx].input.id.clone()).collect();
    variants.push(SetVariant {
      order_ids,
      evaluation,
      total_objective,
    });
  }

  SetBuildResult { variants }
}

#[tauri::command]
pub fn evaluate_set_transitions(
  app: AppHandle,
  tracks: Vec<SetTrackInput>,
  options: Option<SetBuildOptions>,
) -> SetEvaluation {
  let opts = options.unwrap_or_default();
  let mut prepared = prepare_tracks_from_app(&app, tracks);
  z_normalize_timbre(&mut prepared);
  let n = prepared.len();
  let matrix: Vec<Vec<TransitionReport>> = (0..n)
    .map(|i| {
      (0..n)
        .map(|j| score_transition(&prepared[i], &prepared[j], opts.avoid_same_artist))
        .collect()
    })
    .collect();
  let order: Vec<usize> = (0..n).collect();
  evaluate_order(&order, &prepared, &matrix)
}

#[tauri::command]
pub fn build_set(
  app: AppHandle,
  tracks: Vec<SetTrackInput>,
  options: SetBuildOptions,
) -> SetBuildResult {
  let prepared = prepare_tracks_from_app(&app, tracks);
  build_set_internal(prepared, &options)
}

#[cfg(test)]
mod tests {
  use super::*;

  fn make_track(id: &str, bpm: f64, key: &str, artist: &str, energy: f32) -> PreparedTrack {
    PreparedTrack {
      input: SetTrackInput {
        id: id.into(),
        path: format!("{id}.mp3"),
        bpm: Some(bpm),
        camelot_key: Some(key.into()),
        artist: Some(artist.into()),
        genre: Some("techno".into()),
        rating: None,
        duration_seconds: Some(300.0),
      },
      bpm: Some(bpm),
      key: parse_camelot(Some(key)),
      artist: norm_text(Some(artist)),
      genre: norm_text(Some("techno")),
      features: Some(TrackFeatures {
        energy_body: energy,
        energy_intro: energy * 0.8,
        energy_outro: energy * 0.8,
        energy_curve: vec![energy; 32],
        groove_fingerprint: vec![1.0 / (32.0f32).sqrt(); 32],
        lufs_integrated: -9.0,
        tempo_confidence: 0.9,
        key_confidence: Some(0.9),
        timbre_vector: vec![0.0; 12],
        intro_bars: Some(8.0),
        outro_bars: Some(8.0),
      }),
      z_timbre: None,
    }
  }

  #[test]
  fn held_karp_matches_locks_and_builds_variants() {
    let tracks = vec![
      make_track("a", 128.0, "8A", "Art1", 0.2),
      make_track("b", 129.0, "9A", "Art2", 0.4),
      make_track("c", 130.0, "10A", "Art3", 0.6),
      make_track("d", 131.0, "11A", "Art4", 0.8),
      make_track("e", 132.0, "12A", "Art5", 0.9),
      make_track("f", 127.0, "7A", "Art6", 0.1),
    ];
    let opts = SetBuildOptions {
      arc: EnergyArcPreset::Warmup,
      lock_first: true,
      lock_last: true,
      avoid_same_artist: true,
      variants: Some(3),
      target_count: None,
      target_minutes: None,
    };
    let res = build_set_internal(tracks, &opts);
    assert!(!res.variants.is_empty());
    let first = &res.variants[0];
    assert_eq!(first.order_ids.first().unwrap(), "a");
    assert_eq!(first.order_ids.last().unwrap(), "f");
    assert_eq!(first.order_ids.len(), 6);
  }

  #[test]
  fn avoids_same_artist_when_possible() {
    let tracks = vec![
      make_track("a1", 128.0, "8A", "Same", 0.5),
      make_track("a2", 128.0, "8A", "Same", 0.5),
      make_track("b1", 128.0, "8A", "Other", 0.5),
    ];
    let opts = SetBuildOptions {
      arc: EnergyArcPreset::Steady,
      lock_first: false,
      lock_last: false,
      avoid_same_artist: true,
      variants: Some(1),
      target_count: None,
      target_minutes: None,
    };
    let res = build_set_internal(tracks, &opts);
    assert_eq!(res.variants[0].order_ids[1], "b1");
  }

  #[test]
  fn heuristic_handles_24_tracks() {
    let tracks: Vec<PreparedTrack> = (0..24)
      .map(|i| {
        let bpm = 126.0 + (i % 6) as f64;
        let key = format!("{}A", (i % 12) + 1);
        make_track(&format!("t{i}"), bpm, &key, &format!("A{i}"), (i as f32) / 23.0)
      })
      .collect();
    let opts = SetBuildOptions {
      arc: EnergyArcPreset::PeakWave,
      lock_first: true,
      lock_last: false,
      avoid_same_artist: true,
      variants: Some(3),
      target_count: None,
      target_minutes: None,
    };
    let res = build_set_internal(tracks, &opts);
    assert!(!res.variants.is_empty());
    assert_eq!(res.variants[0].order_ids.len(), 24);
    assert_eq!(res.variants[0].order_ids[0], "t0");
  }
}
