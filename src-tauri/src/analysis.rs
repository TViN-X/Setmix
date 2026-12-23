//! Анализ трека для редактора сетки/cue: BPM, первый бит, трёхполосная волна.
//! Результат хранится в `<app_data_dir>/track_analysis/<sha256(path)>.json`.
//! Аудио декодируется ffmpeg в mono 22.05 kHz; в файл тегов ничего не пишется.

use crate::ffmpeg::resolve_binary;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Emitter, Manager};

pub const ANALYSIS_VERSION: u32 = 3;
const ANALYSIS_SAMPLE_RATE: u32 = 22050;
const BINS_PER_SECOND: u32 = 150;
const MAX_DURATION_SECS: f64 = 1800.0;
const HOT_CUE_SLOTS: usize = 8;
const KEY_SEGMENT_SECONDS: f64 = 18.0;
const KEY_PCM_CACHE_MAX: usize = 12;

static KEY_PCM_CACHE: OnceLock<Mutex<HashMap<String, Vec<u8>>>> = OnceLock::new();

fn key_pcm_cache() -> &'static Mutex<HashMap<String, Vec<u8>>> {
  KEY_PCM_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn norm_cache_key(path: &str) -> String {
  path.replace('\\', "/").to_lowercase()
}

/// Упаковывает 1–3 сегмента по 18 с в бинарный буфер для передачи в Essentia Web Worker:
/// [u32 sample_rate][u32 seg_count][u32 len_0 .. len_k][i16 samples...]
/// Это полностью убирает `fetch` + `decodeAudioData` из main thread WebView.
fn pack_key_segments_i16(samples: &[f32], sr: u32) -> Vec<u8> {
  let total = samples.len();
  if total == 0 || sr == 0 {
    return Vec::new();
  }
  let decoded_secs = total as f64 / f64::from(sr);
  let seg_len = ((KEY_SEGMENT_SECONDS * f64::from(sr)).floor() as usize).max(1);
  let centers: &[f64] = if decoded_secs > KEY_SEGMENT_SECONDS * 2.5 {
    &[0.2, 0.5, 0.8]
  } else if decoded_secs > KEY_SEGMENT_SECONDS {
    &[0.25, 0.75]
  } else {
    &[]
  };

  let mut ranges: Vec<(usize, usize)> = Vec::new();
  if centers.is_empty() {
    ranges.push((0, total));
  } else {
    for &c in centers {
      let mut start = (total as f64 * c - seg_len as f64 * 0.5).floor().max(0.0) as usize;
      if start + seg_len > total {
        start = total.saturating_sub(seg_len);
      }
      start = start.min(total.saturating_sub(1));
      if ranges.iter().any(|(s, _)| *s == start) {
        continue;
      }
      ranges.push((start, (start + seg_len).min(total)));
    }
  }

  let total_samples: usize = ranges.iter().map(|(s, e)| e - s).sum();
  let mut out = Vec::with_capacity(8 + ranges.len() * 4 + total_samples * 2);
  out.extend_from_slice(&sr.to_le_bytes());
  out.extend_from_slice(&(ranges.len() as u32).to_le_bytes());
  for (s, e) in &ranges {
    out.extend_from_slice(&((e - s) as u32).to_le_bytes());
  }
  for (s, e) in &ranges {
    for &v in &samples[*s..*e] {
      let q = (v.clamp(-1.0, 1.0) * 32767.0).round() as i16;
      out.extend_from_slice(&q.to_le_bytes());
    }
  }
  out
}

/// Забирает упакованные i16-сегменты для анализа тональности в Web Worker (бинарный ответ).
#[tauri::command]
pub fn take_key_segments(path: String) -> tauri::ipc::Response {
  let key = norm_cache_key(&path);
  let bytes = key_pcm_cache()
    .lock()
    .ok()
    .and_then(|mut map| map.remove(&key))
    .unwrap_or_default();
  tauri::ipc::Response::new(bytes)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CuePoint {
  pub position_ms: f64,
  #[serde(default)]
  pub label: String,
  /// Цвет в #rrggbb; пусто — цвет слота по умолчанию.
  #[serde(default)]
  pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackAnalysis {
  pub path: String,
  pub version: u32,
  pub file_size: u64,
  pub modified_ms: u64,
  pub duration_ms: f64,
  pub sample_rate: u32,
  pub sample_count: u64,
  pub bpm: f64,
  pub first_beat_ms: f64,
  pub main_cue_ms: Option<f64>,
  #[serde(default)]
  pub hot_cues: Vec<Option<CuePoint>>,
  /// base64 от массива байтов [low, mid, high] × N (0..127), 150 бинов/сек.
  pub waveform: String,
  pub bins_per_second: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisProgressEvent {
  pub path: String,
  pub stage: String,
}

pub fn analysis_dir(app: &AppHandle) -> Result<PathBuf, String> {
  let base = app
    .path()
    .app_data_dir()
    .map_err(|e| format!("Не удалось определить папку данных приложения: {e}"))?;
  let dir = base.join("track_analysis");
  fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку анализа треков: {e}"))?;
  Ok(dir)
}

fn cache_file(dir: &Path, path: &str) -> PathBuf {
  let mut hasher = Sha256::new();
  hasher.update(path.replace('\\', "/").to_lowercase().as_bytes());
  dir.join(format!("{}.json", hex::encode(hasher.finalize())))
}

fn file_signature(path: &Path) -> Result<(u64, u64), String> {
  let meta = fs::metadata(path).map_err(|e| format!("Файл недоступен: {e}"))?;
  let modified_ms = meta
    .modified()
    .ok()
    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
    .map(|d| d.as_millis() as u64)
    .unwrap_or(0);
  Ok((meta.len(), modified_ms))
}

/// Читает сохранённый анализ, если файл не менялся с момента расчёта.
pub fn load_analysis(dir: &Path, path: &str) -> Option<TrackAnalysis> {
  let (size, modified) = file_signature(Path::new(path)).ok()?;
  let bytes = fs::read(cache_file(dir, path)).ok()?;
  let a: TrackAnalysis = serde_json::from_slice(&bytes).ok()?;
  if a.version != ANALYSIS_VERSION
    || a.file_size != size
    || a.modified_ms != modified
    || a.path.replace('\\', "/").to_lowercase() != path.replace('\\', "/").to_lowercase()
  {
    return None;
  }
  Some(a)
}

/// Как [`load_analysis`], но находит кэш и по пути с обратными слешами:
/// анализ сохраняется с путём через `/`, а из таблицы может прийти исходный путь Windows.
pub fn load_analysis_lenient(dir: &Path, path: &str) -> Option<TrackAnalysis> {
  load_analysis(dir, path).or_else(|| {
    let normalized = path.replace('\\', "/");
    (normalized != path).then(|| load_analysis(dir, &normalized)).flatten()
  })
}

fn write_analysis(dir: &Path, analysis: &TrackAnalysis) -> Result<(), String> {
  let bytes = serde_json::to_vec(analysis).map_err(|e| format!("Ошибка сериализации анализа: {e}"))?;
  let target = cache_file(dir, &analysis.path);
  let tmp = target.with_extension("json.tmp");
  fs::write(&tmp, bytes).map_err(|e| format!("Не удалось сохранить анализ: {e}"))?;
  fs::rename(&tmp, &target).map_err(|e| format!("Не удалось заменить файл анализа: {e}"))
}

/// Декодирует файл в mono f32 22.05 кГц через ffmpeg (только чтение).
/// На Windows понижаем приоритет процесса (BELOW_NORMAL_PRIORITY_CLASS), чтобы
/// фоновый анализ не отнимал CPU у отрисовки интерфейса и аудиопотока плеера.
fn decode_mono(ffmpeg_bin: &Path, path: &Path) -> Result<Vec<f32>, String> {
  let mut cmd = Command::new(ffmpeg_bin);
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
    cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
  }
  #[cfg(not(windows))]
  apply_no_window(&mut cmd);
  cmd
    .args(["-v", "error", "-i"])
    .arg(path)
    .args(["-vn", "-ac", "1", "-ar", &ANALYSIS_SAMPLE_RATE.to_string()])
    .args(["-t", &MAX_DURATION_SECS.to_string(), "-f", "f32le", "-"]);
  cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
  let mut child = cmd.spawn().map_err(|e| format!("ffmpeg не запускается: {e}"))?;
  let mut stdout = child.stdout.take().ok_or_else(|| "ffmpeg stdout недоступен".to_string())?;
  let mut stderr = child.stderr.take().ok_or_else(|| "ffmpeg stderr недоступен".to_string())?;
  let reader = std::thread::spawn(move || {
    let mut out = Vec::new();
    let _ = stdout.read_to_end(&mut out);
    out
  });
  let err_reader = std::thread::spawn(move || {
    let mut s = String::new();
    let _ = stderr.read_to_string(&mut s);
    s
  });
  let status = child.wait().map_err(|e| format!("Ошибка ожидания ffmpeg: {e}"))?;
  let raw = reader.join().unwrap_or_default();
  let err = err_reader.join().unwrap_or_default();
  if !status.success() {
    return Err(format!("Не удалось декодировать аудио: {}", err.trim()));
  }
  if raw.len() < 4 {
    return Err("В файле нет аудиоданных".into());
  }
  let mut out = Vec::with_capacity(raw.len() / 4);
  for chunk in raw.chunks_exact(4) {
    out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
  }
  if out.is_empty() {
    return Err("В файле нет аудиоданных".into());
  }
  Ok(out)
}

// ---------- биквады для трёх полос ----------

#[derive(Clone)]
struct Biquad {
  b0: f64,
  b1: f64,
  b2: f64,
  a1: f64,
  a2: f64,
  x1: f64,
  x2: f64,
  y1: f64,
  y2: f64,
}

impl Biquad {
  fn new(kind: &str, freq: f64, q: f64, sr: f64) -> Self {
    let w0 = 2.0 * std::f64::consts::PI * (freq / sr).clamp(0.0001, 0.49);
    let (sin, cos) = w0.sin_cos();
    let alpha = sin / (2.0 * q);
    let (b0, b1, b2) = match kind {
      "lp" => ((1.0 - cos) / 2.0, 1.0 - cos, (1.0 - cos) / 2.0),
      "hp" => ((1.0 + cos) / 2.0, -(1.0 + cos), (1.0 + cos) / 2.0),
      _ => (alpha, 0.0, -alpha), // bandpass, constant peak gain
    };
    let a0 = 1.0 + alpha;
    Self { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: -2.0 * cos / a0, a2: (1.0 - alpha) / a0, x1: 0.0, x2: 0.0, y1: 0.0, y2: 0.0 }
  }
  #[inline]
  fn process(&mut self, x: f64) -> f64 {
    let y = self.b0 * x + self.b1 * self.x1 + self.b2 * self.x2 - self.a1 * self.y1 - self.a2 * self.y2;
    self.x2 = self.x1;
    self.x1 = x;
    self.y2 = self.y1;
    self.y1 = y;
    y
  }
}

/// Трёхполосная огибающая для волны: пиковые значения [low, mid, high] на бин.
fn compute_waveform(samples: &[f32], sr: u32) -> Vec<[u8; 3]> {
  let sr_f = f64::from(sr.max(1));
  let bins = ((samples.len() as f64 / sr_f) * f64::from(BINS_PER_SECOND)).ceil().max(1.0) as usize;
  let mut low: Vec<f64> = Vec::with_capacity(bins);
  let mut mid: Vec<f64> = Vec::with_capacity(bins);
  let mut high: Vec<f64> = Vec::with_capacity(bins);
  let mut lp1 = Biquad::new("lp", 300.0, 0.707, sr_f);
  let mut lp2 = Biquad::new("lp", 300.0, 0.707, sr_f);
  let mut hp1 = Biquad::new("hp", 2000.0, 0.707, sr_f);
  let mut hp2 = Biquad::new("hp", 2000.0, 0.707, sr_f);
  let mut bp_hi = Biquad::new("bp", 1300.0, 0.707, sr_f);
  let mut bp_lo = Biquad::new("bp", 250.0, 0.707, sr_f);
  let mut acc = [0.0f64; 3];
  let mut fill = 0usize;
  for (i, &s) in samples.iter().enumerate() {
    let x = f64::from(s);
    let l = lp2.process(lp1.process(x));
    let h = hp2.process(hp1.process(x));
    // Полоса 250–1300 Гц: разность двух bandpass-фильтров.
    let m = bp_hi.process(x) - bp_lo.process(x);
    acc[0] = acc[0].max(l.abs());
    acc[1] = acc[1].max(m.abs());
    acc[2] = acc[2].max(h.abs());
    fill += 1;
    let bin_len = (sr as usize / BINS_PER_SECOND as usize).max(1);
    if fill >= bin_len || i + 1 == samples.len() {
      low.push(acc[0]);
      mid.push(acc[1]);
      high.push(acc[2]);
      acc = [0.0; 3];
      fill = 0;
    }
  }
  let peak = |v: &[f64]| v.iter().cloned().fold(0.0f64, f64::max).max(1e-9);
  let (pl, pm, ph) = (peak(&low), peak(&mid), peak(&high));
  let mut out = Vec::with_capacity(bins);
  for i in 0..low.len() {
    let to = |v: f64, p: f64| -> u8 {
      // Некоторое сжатие динамики, чтобы тихие участки были видны.
      let n = (v / p).clamp(0.0, 1.0).powf(0.6);
      (n * 127.0).round().clamp(0.0, 127.0) as u8
    };
    out.push([to(low[i], pl), to(mid[i], pm), to(high[i], ph)]);
  }
  out.truncate(bins);
  out
}

/// Складывает onset-огибающую по фазе периода бита (с `bins` корзинами) и
/// возвращает (пик/среднее, фаза первого бита в мс). Пик/среднее — контраст:
/// чем ровнее биты сетки с данным BPM, тем выше значение.
fn fold_beat_profile(smooth: &[f64], frame_rate: f64, bpm: f64, bins: usize) -> (f64, f64) {
  if !(bpm.is_finite()) || bpm <= 0.0 || bins < 4 {
    return (0.0, 0.0);
  }
  let period_frames = frame_rate * 60.0 / bpm;
  if !(period_frames.is_finite()) || period_frames <= 0.0 {
    return (0.0, 0.0);
  }
  let mut hist = vec![0.0f64; bins];
  for (idx, &v) in smooth.iter().enumerate() {
    if v <= 0.0 {
      continue;
    }
    let phase = ((idx as f64) % period_frames) / period_frames;
    let b = ((phase * bins as f64) as usize).min(bins - 1);
    hist[b] += v;
  }
  // Лёгкое круговое сглаживание, чтобы не терять пик между корзинами.
  let mut sm = vec![0.0f64; bins];
  for i in 0..bins {
    sm[i] = hist[i] + 0.5 * hist[(i + bins - 1) % bins] + 0.5 * hist[(i + 1) % bins];
  }
  let mut bi = 0usize;
  let mut peak = f64::MIN;
  for (i, &v) in sm.iter().enumerate() {
    if v > peak {
      peak = v;
      bi = i;
    }
  }
  let mean = sm.iter().sum::<f64>() / bins as f64;
  if !(peak > 0.0) || !(mean > 0.0) {
    return (0.0, 0.0);
  }
  let a = sm[(bi + bins - 1) % bins];
  let b = sm[bi];
  let c = sm[(bi + 1) % bins];
  let denom = a - 2.0 * b + c;
  let off = if denom.abs() > 1e-12 { 0.5 * (a - c) / denom } else { 0.0 };
  let frac = ((bi as f64 + off).rem_euclid(bins as f64)) / bins as f64;
  (peak / mean, frac * 60_000.0 / bpm)
}

/// Перебор BPM вокруг `center` с шагом `step`; максимум контраста сетки.
fn refine_bpm(
  smooth: &[f64],
  frame_rate: f64,
  center: f64,
  radius: f64,
  step: f64,
  bins: usize,
) -> (f64, f64) {
  let steps = ((radius / step).floor() as i64).max(0);
  let mut best_bpm = center;
  let mut best_score = f64::MIN;
  for i in -steps..=steps {
    let bpm = center + i as f64 * step;
    if !(bpm.is_finite()) || bpm < 20.0 || bpm > 500.0 {
      continue;
    }
    let (score, _) = fold_beat_profile(smooth, frame_rate, bpm, bins);
    if score > best_score {
      best_score = score;
      best_bpm = bpm;
    }
  }
  (best_bpm, best_score)
}

/// Фильтр нулевой фазы (forward-backward biquad): убирает групповую задержку
/// низкочастотного фильтра, чтобы атака бочки оставалась ровно на своём месте.
fn zero_phase_lp(samples: &[f32], freq: f64, q: f64, sr_f: f64) -> Vec<f32> {
  let mut fwd = vec![0.0f32; samples.len()];
  let mut lp1 = Biquad::new("lp", freq, q, sr_f);
  for (i, &s) in samples.iter().enumerate() {
    fwd[i] = lp1.process(f64::from(s)) as f32;
  }
  let mut lp2 = Biquad::new("lp", freq, q, sr_f);
  for v in fwd.iter_mut().rev() {
    *v = lp2.process(f64::from(*v)) as f32;
  }
  fwd
}

/// Строит адаптивную onset-огибающую по RMS-энергии фрейма:
/// логарифмическое сжатие → положительная разность → вычитание локального
/// среднего (радиус 6) → 3-точечное сглаживание.
fn build_adaptive_onset(env: &[f64]) -> Vec<f64> {
  let frames = env.len();
  if frames < 4 {
    return vec![0.0; frames];
  }
  let mut onset = vec![0.0f64; frames];
  let mut prev = (1.0 + env[0] * 40.0).ln();
  for f in 1..frames {
    let cur = (1.0 + env[f] * 40.0).ln();
    onset[f] = (cur - prev).max(0.0);
    prev = cur;
  }
  // Вычитаем локальный порог, чтобы тянущиеся пэды и бас не размазывали транзиенты
  let radius = 6usize;
  let mut adaptive = vec![0.0f64; frames];
  let mut prefix = Vec::with_capacity(frames + 1);
  prefix.push(0.0f64);
  for &v in &onset {
    prefix.push(prefix.last().unwrap() + v);
  }
  for f in 0..frames {
    let s = f.saturating_sub(radius);
    let e = (f + radius + 1).min(frames);
    let local_mean = (prefix[e] - prefix[s]) / (e - s).max(1) as f64;
    adaptive[f] = (onset[f] - local_mean * 0.55).max(0.0);
  }
  let mut smooth = vec![0.0f64; frames];
  for f in 1..frames - 1 {
    smooth[f] = 0.25 * adaptive[f - 1] + 0.5 * adaptive[f] + 0.25 * adaptive[f + 1];
  }
  smooth
}

/// Вспомогательная проверка отношения пика на половине периода (фаза 0.5)
/// к основному пику (фаза 0.0) — отличает 174 BPM DnB от ложных 87 BPM.
fn half_phase_ratio(smooth: &[f64], frame_rate: f64, bpm: f64, bins: usize) -> f64 {
  if !(bpm.is_finite()) || bpm <= 0.0 || bins < 8 {
    return 0.0;
  }
  let period_frames = frame_rate * 60.0 / bpm;
  if !(period_frames.is_finite()) || period_frames <= 0.0 {
    return 0.0;
  }
  let mut hist = vec![0.0f64; bins];
  for (idx, &v) in smooth.iter().enumerate() {
    if v <= 0.0 {
      continue;
    }
    let phase = ((idx as f64) % period_frames) / period_frames;
    let b = ((phase * bins as f64) as usize).min(bins - 1);
    hist[b] += v;
  }
  let mut sm = vec![0.0f64; bins];
  for i in 0..bins {
    sm[i] = hist[i] + 0.5 * hist[(i + bins - 1) % bins] + 0.5 * hist[(i + 1) % bins];
  }
  let mut bi = 0usize;
  let mut main_peak = 0.0f64;
  for (i, &v) in sm.iter().enumerate() {
    if v > main_peak {
      main_peak = v;
      bi = i;
    }
  }
  if main_peak <= 1e-9 {
    return 0.0;
  }
  let half_center = (bi + bins / 2) % bins;
  let window = (bins / 12).max(2) as isize;
  let mut half_peak = 0.0f64;
  for d in -window..=window {
    let idx = (half_center as isize + d).rem_euclid(bins as isize) as usize;
    if sm[idx] > half_peak {
      half_peak = sm[idx];
    }
  }
  half_peak / main_peak
}

/// Оценка темпа и фазы по многополосной onset-огибающей нулевой фазы.
/// Хорошо работает и на прямом бите (House/Techno/Trance 115–145 BPM),
/// и на быстрых ломаных ритмах (Drum & Bass 160–185 BPM).
fn detect_tempo_and_phase(samples: &[f32], sr: u32, bpm_hint: Option<f64>) -> (f64, f64) {
  let sr_f = f64::from(sr.max(1));
  let hop = 128usize;
  let frames = samples.len() / hop;
  if frames < 64 {
    return (120.0, 0.0);
  }

  // Фильтр нулевой фазы для бочки (< 180 Гц) — без групповой задержки.
  let kick_sig = zero_phase_lp(samples, 180.0, 0.707, sr_f);
  let mut bp_mid_hi = Biquad::new("bp", 1800.0, 0.707, sr_f);
  let mut bp_mid_lo = Biquad::new("bp", 250.0, 0.707, sr_f);
  let mut hp_hi = Biquad::new("hp", 2000.0, 0.707, sr_f);

  let mut full_env = Vec::with_capacity(frames);
  let mut low_env = Vec::with_capacity(frames);
  let mut mid_env = Vec::with_capacity(frames);
  let mut high_env = Vec::with_capacity(frames);

  for f in 0..frames {
    let s0 = f * hop;
    let s1 = s0 + hop;
    let mut sf = 0.0f64;
    let mut sl = 0.0f64;
    let mut sm = 0.0f64;
    let mut sh = 0.0f64;
    for i in s0..s1 {
      let x = f64::from(samples[i]);
      let l = f64::from(kick_sig[i]);
      let m = bp_mid_hi.process(x) - bp_mid_lo.process(x);
      let h = hp_hi.process(x);
      sf += x * x;
      sl += l * l;
      sm += m * m;
      sh += h * h;
    }
    let inv = 1.0 / hop as f64;
    full_env.push((sf * inv).sqrt());
    low_env.push((sl * inv).sqrt());
    mid_env.push((sm * inv).sqrt());
    high_env.push((sh * inv).sqrt());
  }

  let full_smooth = build_adaptive_onset(&full_env);
  let low_smooth = build_adaptive_onset(&low_env);
  let mid_smooth = build_adaptive_onset(&mid_env);
  let high_smooth = build_adaptive_onset(&high_env);

  let mean_of = |v: &[f64]| v.iter().sum::<f64>() / v.len().max(1) as f64;
  let m_full = mean_of(&full_smooth);
  let m_low = mean_of(&low_smooth);
  let m_mid = mean_of(&mid_smooth);
  let m_high = mean_of(&high_smooth);

  let has_kick_band = m_full > 1e-6 && m_low > m_full * 0.12;
  let comb_smooth: Vec<f64> = if has_kick_band {
    let nl = 1.0 / m_low.max(1e-9);
    let nm = 1.0 / m_mid.max(1e-9);
    let nh = 1.0 / m_high.max(1e-9);
    (0..frames)
      .map(|f| 0.50 * (low_smooth[f] * nl) + 0.35 * (mid_smooth[f] * nm) + 0.15 * (high_smooth[f] * nh))
      .collect()
  } else {
    full_smooth.clone()
  };

  let frame_rate = sr_f / hop as f64;
  let min_lag = ((frame_rate * 60.0 / 210.0).floor() as usize).max(2);
  let max_lag = ((frame_rate * 60.0 / 40.0).ceil() as usize).min(frames / 2);
  if max_lag <= min_lag {
    return (120.0, 0.0);
  }

  // Нормированная автокорреляция на широком диапазоне 40..210 BPM
  let mean = mean_of(&comb_smooth);
  let var: f64 = comb_smooth.iter().map(|v| (v - mean) * (v - mean)).sum::<f64>().max(1e-12);
  let mut corr = vec![0.0f64; max_lag + 1];
  for lag in min_lag..=max_lag {
    let mut acc = 0.0f64;
    for f in 0..frames - lag {
      acc += (comb_smooth[f] - mean) * (comb_smooth[f + lag] - mean);
    }
    let scale = frames as f64 / (frames - lag).max(1) as f64;
    corr[lag] = (acc * scale / var).max(0.0);
  }

  let sample_corr = |lag_f: f64| -> f64 {
    if lag_f < min_lag as f64 || lag_f >= max_lag as f64 {
      return 0.0;
    }
    let i0 = lag_f.floor() as usize;
    let frac = lag_f - i0 as f64;
    corr[i0] * (1.0 - frac) + corr[i0 + 1] * frac
  };

  // Многогармонический гребёночный отклик (L, 2L, 4L, 3L) + широкий DJ-приор
  // под 115–145 BPM (House/Techno) и 160–182 BPM (Drum & Bass).
  let search_min = ((frame_rate * 60.0 / 192.0).floor() as usize).max(min_lag);
  let search_max = ((frame_rate * 60.0 / 70.0).ceil() as usize).min(max_lag);
  let mut lag_score = vec![0.0f64; max_lag + 1];
  for lag in search_min..=search_max {
    let lf = lag as f64;
    let comb = sample_corr(lf)
      + 0.85 * sample_corr(2.0 * lf)
      + 0.60 * sample_corr(4.0 * lf);
    let bpm = 60.0 * frame_rate / lf;
    let p_house = (-0.5 * ((bpm - 128.0) / 26.0).powi(2)).exp();
    let p_dnb = 0.96 * (-0.5 * ((bpm - 174.0) / 14.0).powi(2)).exp();
    let prior = (0.35 + 0.65 * p_house.max(p_dnb)).clamp(0.35, 1.0);
    lag_score[lag] = comb * prior;
  }

  let mut best_lag = search_min;
  for lag in search_min..=search_max {
    if lag_score[lag] > lag_score[best_lag] {
      best_lag = lag;
    }
  }
  let mut lag_f = best_lag as f64;
  if best_lag > search_min && best_lag < search_max {
    let a = lag_score[best_lag - 1];
    let b = lag_score[best_lag];
    let c = lag_score[best_lag + 1];
    let denom = a - 2.0 * b + c;
    if denom.abs() > 1e-12 {
      lag_f += 0.5 * (a - c) / denom;
    }
  }

  let mut bpm = 60.0 * frame_rate / lag_f;
  while bpm < 70.0 {
    bpm *= 2.0;
  }
  while bpm > 192.0 {
    bpm /= 2.0;
  }

  // Трёхступенчатое уточнение BPM по контрасту фазовой гистограммы
  let (coarse_bpm, _) = refine_bpm(&comb_smooth, frame_rate, bpm, 2.0, 0.02, 64);
  let (mid_bpm, _) = refine_bpm(&comb_smooth, frame_rate, coarse_bpm, 0.05, 0.002, 96);
  let (fine_bpm, fine_score) = refine_bpm(&comb_smooth, frame_rate, mid_bpm, 0.004, 0.0002, 192);
  bpm = fine_bpm;
  let mut best_score = fine_score;

  // Притягиваем темп к целому (или полуцелому) BPM, если контраст не теряется
  let rounded = fine_bpm.round();
  if (fine_bpm - rounded).abs() <= 0.08 {
    let (r_score, _) = fold_beat_profile(&comb_smooth, frame_rate, rounded, 192);
    if r_score >= 0.96 * fine_score {
      bpm = rounded;
      best_score = r_score;
    }
  } else {
    let half = (fine_bpm * 2.0).round() / 2.0;
    if (fine_bpm - half).abs() <= 0.06 {
      let (h_score, _) = fold_beat_profile(&comb_smooth, frame_rate, half, 192);
      if h_score >= 0.97 * fine_score {
        bpm = half;
        best_score = h_score;
      }
    }
  }

  // Разрешение половинного/двойного темпа (например, DnB 87 BPM → 174 BPM):
  // если на фазе 0.5 стоит сильный снэйр (>= 45% основного пика) и удвоенный
  // темп даёт хороший контраст сетки — выбираем двойной темп.
  if (74.0..=96.0).contains(&bpm) {
    let hp_ratio = half_phase_ratio(&comb_smooth, frame_rate, bpm, 64);
    let dbl = bpm * 2.0;
    if hp_ratio >= 0.45 && dbl <= 192.0 {
      let (dc, _) = refine_bpm(&comb_smooth, frame_rate, dbl, 1.0, 0.02, 64);
      let (dm, _) = refine_bpm(&comb_smooth, frame_rate, dc, 0.05, 0.002, 96);
      let (mut df, mut d_score) = refine_bpm(&comb_smooth, frame_rate, dm, 0.004, 0.0002, 192);
      let dr = df.round();
      if (df - dr).abs() <= 0.08 {
        let (dr_score, _) = fold_beat_profile(&comb_smooth, frame_rate, dr, 192);
        if dr_score >= 0.96 * d_score {
          df = dr;
          d_score = dr_score;
        }
      }
      if d_score >= 0.72 * best_score {
        bpm = df;
        best_score = d_score;
      }
    }
  }

  // Разрешение ложного темпа 2/3 (классическая ошибка для DnB: 116 BPM вместо 174 BPM):
  // если на `1.5 * bpm` (в зоне 159..190 BPM) контраст фазовой гистограммы выше,
  // чем на текущем темпе — настоящий темп именно в 1.5 раза быстрее.
  if (106.0..=126.0).contains(&bpm) {
    let sesqui = bpm * 1.5;
    if sesqui <= 192.0 {
      let (sc, _) = refine_bpm(&comb_smooth, frame_rate, sesqui, 1.5, 0.02, 64);
      let (sm, _) = refine_bpm(&comb_smooth, frame_rate, sc, 0.05, 0.002, 96);
      let (mut sf, mut s_score) = refine_bpm(&comb_smooth, frame_rate, sm, 0.004, 0.0002, 192);
      let sr_round = sf.round();
      if (sf - sr_round).abs() <= 0.08 {
        let (sr_score, _) = fold_beat_profile(&comb_smooth, frame_rate, sr_round, 192);
        if sr_score >= 0.96 * s_score {
          sf = sr_round;
          s_score = sr_score;
        }
      }
      if s_score > best_score * 1.04 {
        bpm = sf;
        best_score = s_score;
      }
    }
  }

  // Проверка bpm_hint (не даём «шумной» дробной подсказке перезаписать ровную сетку)
  if let Some(hint) = bpm_hint.filter(|v| v.is_finite() && *v > 0.0) {
    let mut h = hint;
    while h < 70.0 {
      h *= 2.0;
    }
    while h > 192.0 {
      h /= 2.0;
    }
    let (hint_raw_score, _) = fold_beat_profile(&comb_smooth, frame_rate, h, 192);
    if (h - bpm).abs() <= 0.04 && hint_raw_score >= 0.995 * best_score {
      bpm = h;
    } else {
      let (hc, _) = refine_bpm(&comb_smooth, frame_rate, h, 1.0, 0.02, 64);
      let (hm, _) = refine_bpm(&comb_smooth, frame_rate, hc, 0.05, 0.002, 96);
      let (mut hf, mut h_score) = refine_bpm(&comb_smooth, frame_rate, hm, 0.004, 0.0002, 192);
      let h_round = hf.round();
      if (hf - h_round).abs() <= 0.08 {
        let (hr_score, _) = fold_beat_profile(&comb_smooth, frame_rate, h_round, 192);
        if hr_score >= 0.96 * h_score {
          hf = h_round;
          h_score = hr_score;
        }
      }
      if h_score > best_score * 1.02 {
        bpm = hf;
      }
    }
  }

  // Точная фаза с нулевой задержкой: 72% низкочастотного кика + 28% комбинированной огибающей
  let phase_env: Vec<f64> = if has_kick_band {
    let nl = 1.0 / m_low.max(1e-9);
    (0..frames)
      .map(|f| 0.72 * (low_smooth[f] * nl) + 0.28 * comb_smooth[f])
      .collect()
  } else {
    full_smooth
  };

  let (_, raw_phase_ms) = fold_beat_profile(&phase_env, frame_rate, bpm, 192);
  let beat_ms = 60_000.0 / bpm;
  let hop_half_ms = 0.5 * hop as f64 / sr_f * 1000.0;
  let phase_ms = (raw_phase_ms - hop_half_ms).rem_euclid(beat_ms);
  (bpm, phase_ms)
}

/// Определяет смещение сильной доли такта (Bar 1, Beat 1): `r ∈ {0, 1, 2, 3}`.
/// Взвешивает признаки по их уверенности, чтобы плоский шум не перебивал чёткие
/// структурные переходы; для быстрых треков (BPM >= 150, Drum & Bass) добавляет
/// признак 2-step кика (бочка на 1-й доле, на 3-й — сдвинутая на 3.5).
fn detect_downbeat_offset(waveform: &[[u8; 3]], bps: u32, bpm: f64, beat_phase_ms: f64) -> usize {
  if waveform.is_empty() || bps == 0 || !bpm.is_finite() || bpm <= 0.0 {
    return 0;
  }
  let beat_ms = 60_000.0 / bpm;
  let duration_ms = waveform.len() as f64 / f64::from(bps) * 1000.0;
  let num_beats = ((duration_ms - beat_phase_ms) / beat_ms).floor().max(0.0) as usize;
  if num_beats < 8 {
    return 0;
  }

  let mut b_low = vec![0.0f64; num_beats];
  let mut b_mid = vec![0.0f64; num_beats];
  let mut b_high = vec![0.0f64; num_beats];
  let mut b_tot = vec![0.0f64; num_beats];
  let n_bins = waveform.len() as isize;

  for k in 0..num_beats {
    let t = beat_phase_ms + k as f64 * beat_ms;
    let i0 = (((t - 0.08 * beat_ms) / 1000.0) * f64::from(bps)).floor() as isize;
    let i1 = (((t + 0.30 * beat_ms) / 1000.0) * f64::from(bps)).ceil() as isize;
    let s = i0.clamp(0, n_bins - 1) as usize;
    let e = i1.clamp(s as isize + 1, n_bins) as usize;
    let mut sl = 0.0;
    let mut sm = 0.0;
    let mut sh = 0.0;
    for bin in &waveform[s..e] {
      sl += f64::from(bin[0]);
      sm += f64::from(bin[1]);
      sh += f64::from(bin[2]);
    }
    let cnt = (e - s).max(1) as f64;
    b_low[k] = sl / cnt;
    b_mid[k] = sm / cnt;
    b_high[k] = sh / cnt;
    b_tot[k] = b_low[k] + b_mid[k] + b_high[k];
  }

  let mut sorted_tot = b_tot.clone();
  sorted_tot.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
  let p85_tot = sorted_tot[(sorted_tot.len() * 85 / 100).min(sorted_tot.len() - 1)].max(1e-6);

  let mut sorted_low = b_low.clone();
  sorted_low.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
  let p90_low = sorted_low[(sorted_low.len() * 90 / 100).min(sorted_low.len() - 1)];

  // Нормализация с масштабированием по уверенности признака:
  // шумные почти одинаковые значения получают вес ≈ 0.
  let norm_with_conf = |mut scores: [f64; 4]| -> [f64; 4] {
    let min_v = scores.iter().cloned().fold(f64::INFINITY, f64::min);
    let max_v = scores.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    let mean_v = scores.iter().sum::<f64>() / 4.0;
    let span = max_v - min_v;
    if span <= 1e-9 {
      return [0.0; 4];
    }
    let conf = ((max_v - mean_v) / (span * 0.45 + 1e-6)).min(1.0)
      * (span / (mean_v.abs() * 0.18 + 1e-6)).clamp(0.0, 1.0);
    for v in &mut scores {
      *v = ((*v - min_v) / span) * conf;
    }
    scores
  };

  let mean_range = |arr: &[f64], s: usize, e: usize| -> f64 {
    if e <= s {
      return 0.0;
    }
    arr[s..e].iter().sum::<f64>() / (e - s) as f64
  };

  let spectral_diff = |k: usize, w: usize| -> f64 {
    let s0 = k.saturating_sub(w);
    let e1 = (k + w).min(num_beats);
    let dl = mean_range(&b_low, k, e1) - mean_range(&b_low, s0, k);
    let dm = mean_range(&b_mid, k, e1) - mean_range(&b_mid, s0, k);
    let dh = mean_range(&b_high, k, e1) - mean_range(&b_high, s0, k);
    let l1 = dl.abs() + dm.abs() + dh.abs();
    let low_jump = dl.max(0.0) * 1.4;
    l1 * 0.7 + low_jump
  };

  // 1) Bar / Phrase Spectral Novelty (4, 8 и 16 бит / 4 такта)
  let mut novelty_raw = [0.0f64; 4];
  for k in 4..num_beats.saturating_sub(4) {
    let r = k % 4;
    let imm_tot = (b_tot[k] - b_tot[k - 1]).max(0.0);
    let imm_low = (b_low[k] - b_low[k - 1]).max(0.0);
    let mut jump = 1.2 * (imm_tot + 1.5 * imm_low);
    if b_tot[k] >= b_tot[k - 1] * 1.02 || b_low[k] >= b_low[k - 1] * 1.05 {
      jump += spectral_diff(k, 4);
      if k >= 8 && k + 8 <= num_beats {
        jump += 0.7 * spectral_diff(k, 8);
      }
      if k >= 16 && k + 16 <= num_beats {
        jump += 0.9 * spectral_diff(k, 16);
      }
    }
    novelty_raw[r] += jump;
  }
  let novelty = norm_with_conf(novelty_raw);

  // 2) Backbeat Snare/Clap + 2-step Kick Pattern (для DnB >= 150 BPM)
  let mut snare_ratio = [0.0f64; 4];
  let mut mean_low = [0.0f64; 4];
  let mut cnt = [0usize; 4];
  for k in 0..num_beats {
    if b_tot[k] < p85_tot * 0.25 {
      continue;
    }
    let r = k % 4;
    snare_ratio[r] += (b_mid[k] + b_high[k]) / (b_low[k] + 15.0);
    mean_low[r] += b_low[k];
    cnt[r] += 1;
  }
  for r in 0..4 {
    if cnt[r] > 0 {
      snare_ratio[r] /= cnt[r] as f64;
      mean_low[r] /= cnt[r] as f64;
    }
  }
  let mut backbeat_raw = [0.0f64; 4];
  for r in 0..4 {
    let beats_2_4 = snare_ratio[(r + 1) % 4] + snare_ratio[(r + 3) % 4];
    let beats_1_3 = snare_ratio[r] + snare_ratio[(r + 2) % 4];
    backbeat_raw[r] = beats_2_4 - beats_1_3;
  }
  let backbeat = norm_with_conf(backbeat_raw);

  let two_step_kick = if bpm >= 150.0 {
    let mut kick_raw = [0.0f64; 4];
    for r in 0..4 {
      kick_raw[r] = (mean_low[r] - mean_low[(r + 2) % 4]).max(0.0);
    }
    norm_with_conf(kick_raw)
  } else {
    [0.0; 4]
  };

  // 3) First Strong Kick Entry (или общая энергия, если в треке нет саб-баса)
  let mut first = [0.0f64; 4];
  let use_low = p90_low > 12.0;
  let ref_arr = if use_low { &b_low } else { &b_tot };
  let thresh = if use_low { p90_low * 0.35 } else { p85_tot * 0.35 };
  for k in 0..num_beats {
    if ref_arr[k] >= thresh {
      let next_ok = k + 1 < num_beats && b_tot[k + 1] >= p85_tot * 0.20;
      let next2_ok = k + 2 < num_beats && b_tot[k + 2] >= p85_tot * 0.25;
      if next_ok || next2_ok {
        first[k % 4] = 1.0;
        break;
      }
    }
  }

  let mut best_r = 0usize;
  let mut best_score = f64::NEG_INFINITY;
  for r in 0..4 {
    let score = if bpm >= 150.0 {
      0.35 * novelty[r] + 0.22 * backbeat[r] + 0.23 * two_step_kick[r] + 0.20 * first[r]
    } else {
      0.45 * novelty[r] + 0.30 * backbeat[r] + 0.25 * first[r]
    };
    if score > best_score {
      best_score = score;
      best_r = r;
    }
  }
  best_r
}

fn empty_cues() -> Vec<Option<CuePoint>> {
  vec![None; HOT_CUE_SLOTS]
}

/// Чистая функция разбора декодированных сэмплов (для тестов и команды).
pub fn analyze_samples(path: &str, samples: &[f32], sr: u32, file_size: u64, modified_ms: u64) -> TrackAnalysis {
  analyze_samples_with_hint(path, samples, sr, file_size, modified_ms, None)
}

/// Как [`analyze_samples`], с необязательным BPM из анализа таблицы.
pub fn analyze_samples_with_hint(
  path: &str,
  samples: &[f32],
  sr: u32,
  file_size: u64,
  modified_ms: u64,
  bpm_hint: Option<f64>,
) -> TrackAnalysis {
  let (bpm, beat_phase_ms) = detect_tempo_and_phase(samples, sr, bpm_hint);
  let waveform_bins = compute_waveform(samples, sr);
  let bar_offset = detect_downbeat_offset(&waveform_bins, BINS_PER_SECOND, bpm, beat_phase_ms);
  let first_beat_ms = beat_phase_ms + bar_offset as f64 * (60_000.0 / bpm);
  let mut flat = Vec::with_capacity(waveform_bins.len() * 3);
  for b in &waveform_bins {
    flat.extend_from_slice(b);
  }
  use base64::Engine;
  let waveform = base64::engine::general_purpose::STANDARD.encode(&flat);
  let sample_count = samples.len() as u64;
  TrackAnalysis {
    path: path.to_string(),
    version: ANALYSIS_VERSION,
    file_size,
    modified_ms,
    duration_ms: samples.len() as f64 / f64::from(sr.max(1)) * 1000.0,
    sample_rate: sr,
    sample_count,
    bpm: (bpm * 100.0).round() / 100.0,
    first_beat_ms: (first_beat_ms * 10.0).round() / 10.0,
    main_cue_ms: None,
    hot_cues: empty_cues(),
    waveform,
    bins_per_second: BINS_PER_SECOND,
  }
}

#[tauri::command]
pub fn get_track_analysis(app: AppHandle, path: String) -> Result<Option<TrackAnalysis>, String> {
  let dir = analysis_dir(&app)?;
  Ok(load_analysis_lenient(&dir, &path))
}

/// Полный анализ файла (декодирование + расчёт) с сохранением в кэш.
#[tauri::command]
pub async fn analyze_track(
  app: AppHandle,
  path: String,
  bpm_hint: Option<f64>,
  force: Option<bool>,
) -> Result<TrackAnalysis, String> {
  let dir = analysis_dir(&app)?;
  if !force.unwrap_or(false) {
    if let Some(existing) = load_analysis_lenient(&dir, &path) {
      // Старый кэш без подсказки мог посчитать «дробный» BPM: если теперь есть
      // эталон из таблицы и он расходится с сохранённым — пересчитываем.
      // Строгое совпадение с подсказкой (в пределах округления до 0.01 BPM):
      // сетка в кэше должна строиться ровно под тот BPM, который показывает
      // таблица, иначе позиции битов «поплывут» относительно подписи темпа.
      let hint_ok = match bpm_hint.filter(|v| v.is_finite() && *v > 0.0) {
        Some(h) => (existing.bpm - h).abs() < 0.005,
        None => true,
      };
      if hint_ok {
        return Ok(existing);
      }
    }
  }
  let input = PathBuf::from(&path);
  if !input.is_file() {
    return Err(format!("Файл не найден: {path}"));
  }
  let ffmpeg_bin = resolve_binary(&app, "ffmpeg")?;
  let handle = app.clone();
  let res = tauri::async_runtime::spawn_blocking(move || -> Result<TrackAnalysis, String> {
    let _ = handle.emit("analysis://track-progress", AnalysisProgressEvent { path: path.clone(), stage: "decode".into() });
    let samples = decode_mono(&ffmpeg_bin, &input)?;
    let (size, modified) = file_signature(&input)?;
    let sr = ANALYSIS_SAMPLE_RATE;
    let packed_key = pack_key_segments_i16(&samples, sr);
    if !packed_key.is_empty() {
      if let Ok(mut cache) = key_pcm_cache().lock() {
        if cache.len() >= KEY_PCM_CACHE_MAX {
          if let Some(first_key) = cache.keys().next().cloned() {
            cache.remove(&first_key);
          }
        }
        cache.insert(norm_cache_key(&path), packed_key);
      }
    }
    let analysis = analyze_samples_with_hint(&path, &samples, sr, size, modified, bpm_hint);
    write_analysis(&dir, &analysis)?;
    Ok(analysis)
  })
  .await
  .map_err(|e| format!("Ошибка потока анализа: {e}"))?;
  res
}

fn sanitize(mut a: TrackAnalysis) -> Result<TrackAnalysis, String> {
  if a.duration_ms.is_nan() || a.duration_ms <= 0.0 {
    return Err("Некорректная длительность в анализе".into());
  }
  if !a.bpm.is_finite() || a.bpm < 20.0 || a.bpm > 500.0 {
    return Err("BPM должен быть в диапазоне 20–500".into());
  }
  if !a.first_beat_ms.is_finite() {
    return Err("Некорректная позиция первого бита".into());
  }
  if let Some(c) = a.main_cue_ms {
    if !c.is_finite() {
      return Err("Некорректная позиция основного cue".into());
    }
    a.main_cue_ms = Some(c.clamp(0.0, a.duration_ms));
  }
  if a.hot_cues.len() > HOT_CUE_SLOTS {
    a.hot_cues.truncate(HOT_CUE_SLOTS);
  }
  while a.hot_cues.len() < HOT_CUE_SLOTS {
    a.hot_cues.push(None);
  }
  for cue in a.hot_cues.iter_mut().flatten() {
    if !cue.position_ms.is_finite() {
      return Err("Некорректная позиция hot cue".into());
    }
    cue.position_ms = cue.position_ms.clamp(0.0, a.duration_ms);
  }
  a.path = a.path.replace('\\', "/");
  Ok(a)
}

#[tauri::command]
pub fn save_track_analysis(app: AppHandle, analysis: TrackAnalysis) -> Result<TrackAnalysis, String> {
  let dir = analysis_dir(&app)?;
  let mut analysis = sanitize(analysis)?;
  let (size, modified) = file_signature(Path::new(&analysis.path))?;
  // Обновляем подпись файла (например, если только что записали теги BPM/KEY),
  // чтобы кэш анализа сразу оставался актуальным.
  analysis.file_size = size;
  analysis.modified_ms = modified;
  write_analysis(&dir, &analysis)?;
  Ok(analysis)
}

#[cfg(test)]
mod tests {
  use super::*;

  fn clicks(bpm: f64, first_ms: f64, seconds: f64, sr: u32) -> Vec<f32> {
    let n = (seconds * sr as f64) as usize;
    let mut out = vec![0.0f32; n];
    let period = 60.0 / bpm;
    let mut t = first_ms / 1000.0;
    while t < seconds {
      let start = (t * sr as f64) as usize;
      // короткий щелчок: затухающий синус 1 кГц
      for i in 0..((0.03 * sr as f64) as usize).min(n - start.min(n)) {
        let e = (-(i as f64) / (0.005 * sr as f64)).exp();
        out[start + i] += (e * (2.0 * std::f64::consts::PI * 1000.0 * i as f64 / sr as f64).sin() * 0.8) as f32;
      }
      t += period;
    }
    out
  }

  #[test]
  fn detects_bpm_and_first_beat() {
    let sr = 22050;
    let samples = clicks(128.0, 200.0, 30.0, sr);
    let a = analyze_samples("x.mp3", &samples, sr, 1, 1);
    assert!((a.bpm - 128.0).abs() < 1.0, "bpm {}", a.bpm);
    assert!((a.first_beat_ms - 200.0).abs() < 40.0, "first beat {}", a.first_beat_ms);
    let bins = a.waveform.len() / 4 * 3;
    let _ = bins;
    use base64::Engine;
    let raw = base64::engine::general_purpose::STANDARD.decode(&a.waveform).unwrap();
    assert_eq!(raw.len(), (a.duration_ms / 1000.0 * 150.0).ceil() as usize * 3);
    assert!(raw.iter().any(|v| *v > 80));
    assert_eq!(a.hot_cues.len(), HOT_CUE_SLOTS);
  }

  #[test]
  fn sanitize_rejects_bad_values_and_pads_cues() {
    let sr = 22050;
    let samples = clicks(120.0, 0.0, 8.0, sr);
    let mut a = analyze_samples("x.mp3", &samples, sr, 1, 1);
    a.hot_cues.clear();
    a.hot_cues.push(Some(CuePoint { position_ms: 999_999.0, label: "A".into(), color: "".into() }));
    let a = sanitize(a).unwrap();
    assert_eq!(a.hot_cues.len(), HOT_CUE_SLOTS);
    assert_eq!(a.hot_cues[0].as_ref().unwrap().position_ms, a.duration_ms);
    let mut bad = a.clone();
    bad.bpm = 0.0;
    assert!(sanitize(bad).is_err());
  }

  #[test]
  fn detects_downbeat_bar_phase_on_4_4_pattern() {
    let sr = 22050;
    let bpm = 125.0;
    let beat_ms = 60_000.0 / bpm;
    let start_ms = 200.0 + 2.0 * beat_ms; // первая сильная доля начинается со смещения 2 бита
    let seconds = 24.0;
    let n = (seconds * sr as f64) as usize;
    let mut samples = vec![0.0f32; n];

    let total_beats = ((seconds * 1000.0 - start_ms) / beat_ms) as usize;
    for b in 0..total_beats {
      let t = (start_ms + b as f64 * beat_ms) / 1000.0;
      let start = (t * sr as f64) as usize;
      let in_bar = b % 4;
      let is_drop = b >= 4;
      // Бочка (60 Гц) на каждую долю дропа, чуть тише в коротком интро
      let kick_amp = if is_drop { 0.85 } else { 0.45 };
      for i in 0..((0.08 * sr as f64) as usize).min(n.saturating_sub(start)) {
        let e = (-(i as f64) / (0.025 * sr as f64)).exp();
        samples[start + i] += (e * (2.0 * std::f64::consts::PI * 60.0 * i as f64 / sr as f64).sin() * kick_amp) as f32;
      }
      // Клэп/снэйр (1.8 кГц) на долях 2 и 4
      if in_bar == 1 || in_bar == 3 {
        for i in 0..((0.04 * sr as f64) as usize).min(n.saturating_sub(start)) {
          let e = (-(i as f64) / (0.012 * sr as f64)).exp();
          samples[start + i] += (e * (2.0 * std::f64::consts::PI * 1800.0 * i as f64 / sr as f64).sin() * 0.65) as f32;
        }
      }
    }

    let a = analyze_samples("groove.flac", &samples, sr, 1, 1);
    let expected_mod = start_ms % (4.0 * beat_ms);
    let actual_mod = a.first_beat_ms % (4.0 * beat_ms);
    let diff = (actual_mod - expected_mod)
      .abs()
      .min((actual_mod - expected_mod + 4.0 * beat_ms).abs())
      .min((actual_mod - expected_mod - 4.0 * beat_ms).abs());
    assert!(
      diff < 60.0,
      "downbeat mismatch: got {}, expected {} (diff {} ms, bpm {})",
      a.first_beat_ms,
      start_ms,
      diff,
      a.bpm
    );
  }

  #[test]
  fn detects_dnb_174_bpm_and_downbeat() {
    let sr = 22050;
    let bpm = 174.0;
    let beat_ms = 60_000.0 / bpm;
    let start_ms = 180.0 + beat_ms; // первая сильная доля со смещением 1 бит
    let seconds = 20.0;
    let n = (seconds * sr as f64) as usize;
    let mut samples = vec![0.0f32; n];

    let total_beats = ((seconds * 1000.0 - start_ms) / beat_ms) as usize;
    let add_tone = |buf: &mut [f32], t_ms: f64, freq: f64, dur_s: f64, decay_s: f64, amp: f64| {
      let start = ((t_ms / 1000.0) * sr as f64) as usize;
      let len = ((dur_s * sr as f64) as usize).min(buf.len().saturating_sub(start));
      for i in 0..len {
        let e = (-(i as f64) / (decay_s * sr as f64)).exp();
        buf[start + i] += (e * (2.0 * std::f64::consts::PI * freq * i as f64 / sr as f64).sin() * amp) as f32;
      }
    };

    for b in 0..total_beats {
      let t = start_ms + b as f64 * beat_ms;
      let in_bar = b % 4;
      let is_drop = b >= 4;
      let gain = if is_drop { 1.0 } else { 0.4 };
      // Классический 2-step Drum & Bass: кик на 1 и 3.5, снэйр на 2 и 4, хэты восьмыми
      if in_bar == 0 {
        add_tone(&mut samples, t, 60.0, 0.08, 0.025, 0.9 * gain);
      }
      if in_bar == 2 {
        add_tone(&mut samples, t + 0.5 * beat_ms, 60.0, 0.07, 0.022, 0.85 * gain);
      }
      if in_bar == 1 || in_bar == 3 {
        add_tone(&mut samples, t, 1800.0, 0.04, 0.012, 0.72 * gain);
      }
      add_tone(&mut samples, t, 6000.0, 0.015, 0.005, 0.16 * gain);
      add_tone(&mut samples, t + 0.5 * beat_ms, 6000.0, 0.015, 0.005, 0.14 * gain);
    }

    let a = analyze_samples("dnb174.flac", &samples, sr, 1, 1);
    assert!((a.bpm - 174.0).abs() <= 0.5, "DnB bpm mismatch: got {}", a.bpm);

    let bar_ms = 4.0 * beat_ms;
    let expected_mod = start_ms % bar_ms;
    let actual_mod = a.first_beat_ms % bar_ms;
    let diff = (actual_mod - expected_mod)
      .abs()
      .min((actual_mod - expected_mod + bar_ms).abs())
      .min((actual_mod - expected_mod - bar_ms).abs());
    assert!(
      diff < 45.0,
      "DnB downbeat mismatch: got {}, expected {} (diff {} ms, bpm {})",
      a.first_beat_ms,
      start_ms,
      diff,
      a.bpm
    );
  }
}
