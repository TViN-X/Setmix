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

pub const ANALYSIS_VERSION: u32 = 9;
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

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TrackFeatures {
  pub energy_body: f32,
  pub energy_intro: f32,
  pub energy_outro: f32,
  #[serde(default)]
  pub energy_curve: Vec<f32>,
  #[serde(default)]
  pub groove_fingerprint: Vec<f32>,
  pub lufs_integrated: f32,
  pub tempo_confidence: f32,
  #[serde(default)]
  pub key_confidence: Option<f32>,
  #[serde(default)]
  pub timbre_vector: Vec<f32>,
  #[serde(default)]
  pub intro_bars: Option<f32>,
  #[serde(default)]
  pub outro_bars: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackSection {
  /// "intro" | "breakdown" | "buildup" | "drop" | "groove" | "outro"
  pub kind: String,
  pub start_ms: f64,
  pub end_ms: f64,
  pub start_bar: usize,
  pub bars: usize,
  pub energy: f32,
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
  #[serde(default)]
  pub features: Option<TrackFeatures>,
  #[serde(default)]
  pub sections: Vec<TrackSection>,
  /// Флаг: разметка (сетка, секции, cue) сохранялась пользователем вручную.
  #[serde(default)]
  pub manual_edited: bool,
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

/// Обновляет `file_size` и `modified_ms` в уже сохранённом кэше анализа,
/// чтобы запись тегов (например, рейтинга/звёзд) не сбрасывала результаты анализа.
pub fn refresh_analysis_signature(app: &AppHandle, path: &str) {
  let Ok(dir) = analysis_dir(app) else { return };
  let Ok((size, modified)) = file_signature(Path::new(path)) else { return };
  let target = cache_file(&dir, path);
  let Ok(bytes) = fs::read(&target) else { return };
  let Ok(mut a) = serde_json::from_slice::<TrackAnalysis>(&bytes) else { return };
  if a.version != ANALYSIS_VERSION {
    return;
  }
  if a.file_size == size && a.modified_ms == modified {
    return;
  }
  a.file_size = size;
  a.modified_ms = modified;
  let _ = write_analysis(&dir, &a);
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
/// фильтра, чтобы транзиенты бочки и снэйра оставались ровно на своём месте.
fn zero_phase_filter(samples: &[f32], kind: &str, freq: f64, q: f64, sr_f: f64) -> Vec<f32> {
  let mut fwd = vec![0.0f32; samples.len()];
  let mut f1 = Biquad::new(kind, freq, q, sr_f);
  for (i, &s) in samples.iter().enumerate() {
    fwd[i] = f1.process(f64::from(s)) as f32;
  }
  let mut f2 = Biquad::new(kind, freq, q, sr_f);
  for v in fwd.iter_mut().rev() {
    *v = f2.process(f64::from(*v)) as f32;
  }
  fwd
}

/// Фильтр нулевой фазы (forward-backward biquad): убирает групповую задержку
/// низкочастотного фильтра, чтобы атака бочки оставалась ровно на своём месте.
fn zero_phase_lp(samples: &[f32], freq: f64, q: f64, sr_f: f64) -> Vec<f32> {
  zero_phase_filter(samples, "lp", freq, q, sr_f)
}

/// Острая адаптивная onset-огибающая для быстрых ломаных ритмов (DnB / High BPM):
/// сохраняет узкие пики транзиентов бочки и снэйра для точной суб-фреймовой фазы.
fn build_sharp_onset(env: &[f64], radius: usize) -> Vec<f64> {
  let frames = env.len();
  if frames < 4 {
    return vec![0.0; frames];
  }
  let mut onset = vec![0.0f64; frames];
  let mut prev = (1.0 + env[0] * 50.0).ln();
  for f in 1..frames {
    let cur = (1.0 + env[f] * 50.0).ln();
    onset[f] = (cur - prev).max(0.0);
    prev = cur;
  }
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
    adaptive[f] = (onset[f] - local_mean * 0.60).max(0.0);
  }
  let mut smooth = vec![0.0f64; frames];
  for f in 1..frames - 1 {
    smooth[f] = 0.20 * adaptive[f - 1] + 0.60 * adaptive[f] + 0.20 * adaptive[f + 1];
  }
  smooth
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

const DEFAULT_BPM_MIN: f64 = 70.0;
const DEFAULT_BPM_MAX: f64 = 192.0;

/// Нормализует пользовательский диапазон BPM; возвращает `(min, max, is_custom)`.
fn normalize_bpm_range(bpm_min: Option<f64>, bpm_max: Option<f64>) -> (f64, f64, bool) {
  let lo_raw = bpm_min.filter(|v| v.is_finite() && *v >= 40.0 && *v <= 240.0);
  let hi_raw = bpm_max.filter(|v| v.is_finite() && *v >= 50.0 && *v <= 250.0);
  let (lo, hi) = match (lo_raw, hi_raw) {
    (Some(a), Some(b)) if b >= a + 10.0 => (a, b),
    (Some(a), Some(b)) => (a.min(b), (a.max(b)).max(a.min(b) + 20.0).min(250.0)),
    (Some(a), None) => (a, (a * 2.0).clamp(a + 20.0, 250.0)),
    (None, Some(b)) => ((b * 0.5).clamp(40.0, b - 20.0), b),
    (None, None) => (DEFAULT_BPM_MIN, DEFAULT_BPM_MAX),
  };
  let is_custom =
    (lo - DEFAULT_BPM_MIN).abs() > 1.0 || (hi - DEFAULT_BPM_MAX).abs() > 1.0;
  (lo, hi, is_custom)
}

struct TempoAnalysis {
  bpm: f64,
  phase_ms: f64,
  beat_contrast: f64,
  frame_rate: f64,
  sub_env: Vec<f64>,
  mid_env: Vec<f64>,
  high_env: Vec<f64>,
  full_env: Vec<f64>,
  bar_aligned: bool,
}

/// Оценка темпа и фазы по многополосной onset-огибающей нулевой фазы.
/// Хорошо работает и на прямом бите (House/Techno/Trance 115–145 BPM),
/// и на быстрых ломаных ритмах (Drum & Bass 160–185 BPM).
fn detect_tempo_and_phase(
  samples: &[f32],
  sr: u32,
  bpm_hint: Option<f64>,
  bpm_min: Option<f64>,
  bpm_max: Option<f64>,
) -> TempoAnalysis {
  let (range_min, range_max, is_custom_range) = normalize_bpm_range(bpm_min, bpm_max);
  let sr_f = f64::from(sr.max(1));
  let hop = 128usize;
  let frames = samples.len() / hop;
  let frame_rate = sr_f / hop as f64;
  if frames < 64 {
    return TempoAnalysis {
      bpm: (0.5 * (range_min + range_max)).clamp(range_min, range_max),
      phase_ms: 0.0,
      beat_contrast: 1.0,
      frame_rate,
      sub_env: Vec::new(),
      mid_env: Vec::new(),
      high_env: Vec::new(),
      full_env: Vec::new(),
      bar_aligned: false,
    };
  }

  // Фильтры нулевой фазы для бочки (< 180 Гц) и саб-тела бочки (< 140 Гц) — без групповой задержки.
  let kick_sig = zero_phase_lp(samples, 180.0, 0.707, sr_f);
  let sub_sig = zero_phase_lp(samples, 140.0, 0.707, sr_f);
  let mut bp_mid_hi = Biquad::new("bp", 1800.0, 0.707, sr_f);
  let mut bp_mid_lo = Biquad::new("bp", 250.0, 0.707, sr_f);
  let mut hp_hi = Biquad::new("hp", 2000.0, 0.707, sr_f);

  let mut full_env = Vec::with_capacity(frames);
  let mut low_env = Vec::with_capacity(frames);
  let mut sub_env = Vec::with_capacity(frames);
  let mut mid_env = Vec::with_capacity(frames);
  let mut high_env = Vec::with_capacity(frames);

  for f in 0..frames {
    let s0 = f * hop;
    let s1 = s0 + hop;
    let mut sf = 0.0f64;
    let mut sl = 0.0f64;
    let mut ss = 0.0f64;
    let mut sm = 0.0f64;
    let mut sh = 0.0f64;
    for i in s0..s1 {
      let x = f64::from(samples[i]);
      let l = f64::from(kick_sig[i]);
      let sb = f64::from(sub_sig[i]);
      let m = bp_mid_hi.process(x) - bp_mid_lo.process(x);
      let h = hp_hi.process(x);
      sf += x * x;
      sl += l * l;
      ss += sb * sb;
      sm += m * m;
      sh += h * h;
    }
    let inv = 1.0 / hop as f64;
    full_env.push((sf * inv).sqrt());
    low_env.push((sl * inv).sqrt());
    sub_env.push((ss * inv).sqrt());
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

  let corr_min_bpm = (range_max * 1.1).min(260.0);
  let corr_max_bpm = (range_min * 0.6).max(35.0);
  let min_lag = ((frame_rate * 60.0 / corr_min_bpm).floor() as usize).max(2);
  let max_lag = ((frame_rate * 60.0 / corr_max_bpm).ceil() as usize).min(frames / 2);
  if max_lag <= min_lag {
    return TempoAnalysis {
      bpm: (0.5 * (range_min + range_max)).clamp(range_min, range_max),
      phase_ms: 0.0,
      beat_contrast: 1.0,
      frame_rate,
      sub_env,
      mid_env,
      high_env,
      full_env,
      bar_aligned: false,
    };
  }

  // Нормированная автокорреляция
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

  // Многогармонический гребёночный отклик (L, 2L, 4L) внутри заданного диапазона BPM.
  // Для дефолтного широкого диапазона используем мягкий DJ-приор (128 / 174),
  // а для явно заданного пользователем диапазона — плоский (не мешаем выбору).
  let search_min = ((frame_rate * 60.0 / range_max).floor() as usize).max(min_lag);
  let search_max = ((frame_rate * 60.0 / range_min).ceil() as usize).min(max_lag);
  let mut lag_score = vec![0.0f64; max_lag + 1];
  for lag in search_min..=search_max {
    let lf = lag as f64;
    let comb = sample_corr(lf)
      + 0.85 * sample_corr(2.0 * lf)
      + 0.60 * sample_corr(4.0 * lf);
    let bpm = 60.0 * frame_rate / lf;
    let prior = if is_custom_range {
      1.0
    } else {
      let p_house = (-0.5 * ((bpm - 128.0) / 26.0).powi(2)).exp();
      let p_dnb = 0.96 * (-0.5 * ((bpm - 174.0) / 14.0).powi(2)).exp();
      (0.35 + 0.65 * p_house.max(p_dnb)).clamp(0.35, 1.0)
    };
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
  while bpm < range_min {
    bpm *= 2.0;
  }
  while bpm > range_max {
    bpm /= 2.0;
  }
  bpm = bpm.clamp(range_min, range_max);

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
  // делаем это только если удвоенный темп входит в заданный диапазон.
  if (74.0..=96.0).contains(&bpm) {
    let hp_ratio = half_phase_ratio(&comb_smooth, frame_rate, bpm, 64);
    let dbl = bpm * 2.0;
    if hp_ratio >= 0.45 && dbl <= range_max {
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
      if d_score >= 0.72 * best_score && df >= range_min && df <= range_max {
        bpm = df;
        best_score = d_score;
      }
    }
  }

  // Разрешение ложного темпа 2/3 (классическая ошибка для DnB: 116 BPM вместо 174 BPM):
  // только если `1.5 * bpm` входит в заданный диапазон.
  if (106.0..=126.0).contains(&bpm) {
    let sesqui = bpm * 1.5;
    if sesqui <= range_max {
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
      if s_score > best_score * 1.04 && sf >= range_min && sf <= range_max {
        bpm = sf;
        best_score = s_score;
      }
    }
  }

  // Проверка bpm_hint (не даём «шумной» дробной подсказке перезаписать ровную сетку)
  if let Some(hint) = bpm_hint.filter(|v| v.is_finite() && *v > 0.0) {
    let mut h = hint;
    while h < range_min {
      h *= 2.0;
    }
    while h > range_max {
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

  // Точная фаза с нулевой задержкой + защита от захвата половины бита (off-beat bass) и wrap-around у 0 мс.
  let phase_env: Vec<f64> = if has_kick_band {
    let nl = 1.0 / m_low.max(1e-9);
    (0..frames)
      .map(|f| 0.72 * (low_smooth[f] * nl) + 0.28 * comb_smooth[f])
      .collect()
  } else {
    full_smooth
  };

  let phase_ms = detect_beat_phase_ms(&phase_env, &sub_env, has_kick_band, frame_rate, sr_f, hop, bpm);
  TempoAnalysis {
    bpm,
    phase_ms,
    beat_contrast: best_score.max(1.0),
    frame_rate,
    sub_env,
    mid_env,
    high_env,
    full_env,
    bar_aligned: false,
  }
}

/// 4-дольный (1 такт) шаблон барабанного рисунка для High-BPM / Drum & Bass.
/// Возвращает `(лучший_score, позиция_начала_такта_мс, score_со_сдвигом_на_2_доли)`.
fn fold_dnb_bar_profile(
  active: &[(f64, f64, f64, f64)],
  frame_rate: f64,
  bpm: f64,
  hop: usize,
  sr_f: f64,
  bins: usize,
  has_drum_bands: bool,
) -> (f64, f64, f64) {
  if !bpm.is_finite() || bpm <= 0.0 || bins < 16 || active.is_empty() {
    return (0.0, 0.0, 0.0);
  }
  let bar_ms = 240_000.0 / bpm;
  let bar_frames = 4.0 * frame_rate * 60.0 / bpm;
  if !bar_frames.is_finite() || bar_frames <= 0.0 {
    return (0.0, 0.0, 0.0);
  }
  let mut hk_raw = vec![0.0f64; bins];
  let mut hs_raw = vec![0.0f64; bins];
  let mut hf_raw = vec![0.0f64; bins];
  let bins_f = bins as f64;
  for &(fi, wk, ws, wf) in active {
    let phase = (fi % bar_frames) / bar_frames;
    let b = ((phase * bins_f) as usize).min(bins - 1);
    hk_raw[b] += wk;
    hs_raw[b] += ws;
    hf_raw[b] += wf;
  }

  let smooth_norm = |raw: &[f64]| -> Vec<f64> {
    let mut sm = vec![0.0f64; bins];
    let mut sum = 0.0f64;
    for i in 0..bins {
      let v = 0.25 * raw[(i + bins - 1) % bins] + 0.50 * raw[i] + 0.25 * raw[(i + 1) % bins];
      sm[i] = v;
      sum += v;
    }
    let mean = sum / bins as f64;
    if mean > 1e-12 {
      let inv = 1.0 / mean;
      for v in &mut sm {
        *v *= inv;
      }
    }
    sm
  };

  let hk = smooth_norm(&hk_raw);
  let hs = smooth_norm(&hs_raw);
  let hf = smooth_norm(&hf_raw);

  let q = bins / 4;
  let e = bins / 8;
  let mut score = vec![0.0f64; bins];
  if has_drum_bands {
    for b0 in 0..bins {
      let b2 = (b0 + q) % bins;
      let b3 = (b0 + 2 * q) % bins;
      let b3h = (b0 + 2 * q + e) % bins;
      let b4 = (b0 + 3 * q) % bins;
      let k1 = hk[b0];
      let s2 = hs[b2];
      let k_second = hk[b3h].max(0.85 * hk[b3]);
      let s4 = hs[b4];
      let af = 0.35 * hf[b0] + 0.35 * hf[b2] + 0.30 * hf[b4];
      let penalty = 0.25 * (hs[b0] + hs[b3]);
      score[b0] = 1.10 * k1 + 1.35 * s2 + 1.35 * s4 + 0.70 * k_second + 0.50 * af - penalty;
    }
  } else {
    for b0 in 0..bins {
      score[b0] = hf[b0] + hf[(b0 + q) % bins] + hf[(b0 + 2 * q) % bins] + hf[(b0 + 3 * q) % bins];
    }
  }

  let mut best_b = 0usize;
  let mut best_v = f64::NEG_INFINITY;
  for (i, &v) in score.iter().enumerate() {
    if v > best_v {
      best_v = v;
      best_b = i;
    }
  }
  if !(best_v > 0.0) {
    return (0.0, 0.0, 0.0);
  }
  let a = score[(best_b + bins - 1) % bins];
  let b = score[best_b];
  let c = score[(best_b + 1) % bins];
  let denom = a - 2.0 * b + c;
  let off = if denom.abs() > 1e-12 {
    (0.5 * (a - c) / denom).clamp(-0.5, 0.5)
  } else {
    0.0
  };
  let raw_ms = ((best_b as f64 + off).rem_euclid(bins_f)) / bins_f * bar_ms;
  let hop_half_ms = 0.5 * hop as f64 / sr_f * 1000.0;
  let phase_ms = (raw_ms - hop_half_ms).rem_euclid(bar_ms);
  let score_plus2 = score[(best_b + 2 * q) % bins];
  (best_v, phase_ms, score_plus2)
}

fn refine_dnb_bpm(
  active: &[(f64, f64, f64, f64)],
  frame_rate: f64,
  center: f64,
  radius: f64,
  step: f64,
  hop: usize,
  sr_f: f64,
  bins: usize,
  has_drum_bands: bool,
  range_min: f64,
  range_max: f64,
) -> (f64, f64) {
  let steps = ((radius / step).floor() as i64).max(0);
  let mut best_bpm = center.clamp(range_min, range_max);
  let mut best_score = f64::NEG_INFINITY;
  for i in -steps..=steps {
    let bpm = center + i as f64 * step;
    if !bpm.is_finite() || bpm < range_min || bpm > range_max {
      continue;
    }
    let (score, _, _) = fold_dnb_bar_profile(active, frame_rate, bpm, hop, sr_f, bins, has_drum_bands);
    if score > best_score {
      best_score = score;
      best_bpm = bpm;
    }
  }
  (best_bpm, best_score)
}

/// Уточняет выбор между долей 1 (`r = 0`) и долей 3 (`r = 2`) по структурным
/// перепадам энергии на 4/8/16/32 битах для симметричных DnB-паттернов.
fn disambiguate_dnb_bar_half(
  sub_env: &[f64],
  full_env: &[f64],
  frame_rate: f64,
  bpm: f64,
  bar_phase_ms: f64,
) -> f64 {
  let frames = full_env.len();
  if frames == 0 || frame_rate <= 0.0 || !bpm.is_finite() || bpm <= 0.0 {
    return bar_phase_ms;
  }
  let beat_ms = 60_000.0 / bpm;
  let bar_ms = 4.0 * beat_ms;
  let duration_ms = frames as f64 / frame_rate * 1000.0;
  let num_beats = ((duration_ms - bar_phase_ms) / beat_ms).floor().max(0.0) as usize;
  if num_beats < 8 {
    return bar_phase_ms;
  }
  let mut b_low = vec![0.0f64; num_beats];
  let mut b_tot = vec![0.0f64; num_beats];
  let n_frames = frames as isize;
  for k in 0..num_beats {
    let t = bar_phase_ms + k as f64 * beat_ms;
    let i0 = (((t - 0.05 * beat_ms) / 1000.0) * frame_rate).floor() as isize;
    let i1 = (((t + 0.25 * beat_ms) / 1000.0) * frame_rate).ceil() as isize;
    let s = i0.clamp(0, n_frames - 1) as usize;
    let e = i1.clamp(s as isize + 1, n_frames) as usize;
    let (mut sl, mut st) = (0.0, 0.0);
    for j in s..e {
      sl += sub_env[j];
      st += full_env[j];
    }
    let cnt = (e - s).max(1) as f64;
    b_low[k] = sl / cnt;
    b_tot[k] = st / cnt;
  }

  let mut sorted_tot = b_tot.clone();
  sorted_tot.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
  let p85_tot = sorted_tot[(sorted_tot.len() * 85 / 100).min(sorted_tot.len() - 1)].max(1e-9);
  let mut sorted_low = b_low.clone();
  sorted_low.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
  let p90_low = sorted_low[(sorted_low.len() * 90 / 100).min(sorted_low.len() - 1)];
  let has_low = p90_low > 0.01;

  let mut pref_low = Vec::with_capacity(num_beats + 1);
  let mut pref_tot = Vec::with_capacity(num_beats + 1);
  pref_low.push(0.0f64);
  pref_tot.push(0.0f64);
  for k in 0..num_beats {
    pref_low.push(pref_low[k] + b_low[k]);
    pref_tot.push(pref_tot[k] + b_tot[k]);
  }

  let mut drop_raw = [0.0f64; 4];
  for &(w, wt) in &[(4usize, 0.45f64), (8, 0.75), (16, 1.0), (32, 1.3)] {
    if num_beats <= w * 2 {
      continue;
    }
    let inv_w = 1.0 / w as f64;
    for k in w..num_beats - w {
      let prev_l = (pref_low[k] - pref_low[k - w]) * inv_w;
      let next_l = (pref_low[k + w] - pref_low[k]) * inv_w;
      let prev_t = (pref_tot[k] - pref_tot[k - w]) * inv_w;
      let next_t = (pref_tot[k + w] - pref_tot[k]) * inv_w;
      let jl = (next_l - prev_l).max(0.0);
      let jt = (next_t - prev_t).max(0.0);
      let onset_ok = if has_low {
        b_low[k] >= p90_low * 0.40 && b_low[k] > b_low[k - 1] * 1.20
      } else {
        b_tot[k] >= p85_tot * 0.40 && b_tot[k] > b_tot[k - 1] * 1.20
      };
      if !onset_ok {
        continue;
      }
      if k + 1 < num_beats && (b_low[k + 1] - b_low[k]) > (b_low[k] - b_low[k - 1]) * 1.25 {
        continue;
      }
      drop_raw[k % 4] += wt * (1.5 * jl + 0.5 * jt);
    }
  }

  if drop_raw[2] > drop_raw[0] * 1.15 && drop_raw[2] > 0.05 {
    (bar_phase_ms + 2.0 * beat_ms).rem_euclid(bar_ms)
  } else {
    bar_phase_ms
  }
}

/// Выделенный шаблон анализа для высоких скоростей (Drum & Bass / Jungle / Neurofunk 155–195+ BPM):
/// - мелкий шаг `hop = 64` (~2.9 мс на 22050 Гц);
/// - zero-phase полосы удара бочки (65–180 Гц), тела снэйра (180–450 Гц) и щелчка снэйра (1400–6500 Гц),
///   отсекающие тянущийся reese/саб-бас;
/// - взвешивание по активности ударных (фокус на дропах, подавление интро/брейков);
/// - 4-дольное (тактовое) совмещение фазы и уточнение BPM по шаблону `Kick(1) + Snare(2,4) + Kick(3/3.5)`.
fn detect_high_bpm_tempo_and_phase(
  samples: &[f32],
  sr: u32,
  bpm_hint: Option<f64>,
  range_min: f64,
  range_max: f64,
) -> TempoAnalysis {
  let sr_f = f64::from(sr.max(1));
  let hop = 64usize;
  let frames = samples.len() / hop;
  let frame_rate = sr_f / hop as f64;
  if frames < 128 {
    return TempoAnalysis {
      bpm: (0.5 * (range_min + range_max)).clamp(range_min, range_max),
      phase_ms: 0.0,
      beat_contrast: 1.0,
      frame_rate,
      sub_env: Vec::new(),
      mid_env: Vec::new(),
      high_env: Vec::new(),
      full_env: Vec::new(),
      bar_aligned: true,
    };
  }

  let kick_hp = zero_phase_filter(samples, "hp", 65.0, 0.707, sr_f);
  let kick_punch = zero_phase_filter(&kick_hp, "lp", 180.0, 0.707, sr_f);
  drop(kick_hp);
  let sub_sig = zero_phase_lp(samples, 140.0, 0.707, sr_f);
  let sbody_hp = zero_phase_filter(samples, "hp", 180.0, 0.707, sr_f);
  let snare_body = zero_phase_filter(&sbody_hp, "lp", 450.0, 0.707, sr_f);
  drop(sbody_hp);
  let scrack_hp = zero_phase_filter(samples, "hp", 1400.0, 0.707, sr_f);
  let snare_crack = zero_phase_filter(&scrack_hp, "lp", 6500.0, 0.707, sr_f);
  drop(scrack_hp);
  let high_sig = zero_phase_filter(samples, "hp", 2000.0, 0.707, sr_f);

  let mut full_env = Vec::with_capacity(frames);
  let mut kick_env = Vec::with_capacity(frames);
  let mut sub_env = Vec::with_capacity(frames);
  let mut sbody_env = Vec::with_capacity(frames);
  let mut scrack_env = Vec::with_capacity(frames);
  let mut mid_env = Vec::with_capacity(frames);
  let mut high_env = Vec::with_capacity(frames);

  let inv_hop = 1.0 / hop as f64;
  for f in 0..frames {
    let s0 = f * hop;
    let s1 = s0 + hop;
    let (mut sf, mut sk, mut ss, mut sb, mut sc, mut sm, mut sh) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    for i in s0..s1 {
      let x = f64::from(samples[i]);
      let k = f64::from(kick_punch[i]);
      let sb_sub = f64::from(sub_sig[i]);
      let b = f64::from(snare_body[i]);
      let c = f64::from(snare_crack[i]);
      let m = b + 0.5 * c;
      let h = f64::from(high_sig[i]);
      sf += x * x;
      sk += k * k;
      ss += sb_sub * sb_sub;
      sb += b * b;
      sc += c * c;
      sm += m * m;
      sh += h * h;
    }
    full_env.push((sf * inv_hop).sqrt());
    kick_env.push((sk * inv_hop).sqrt());
    sub_env.push((ss * inv_hop).sqrt());
    sbody_env.push((sb * inv_hop).sqrt());
    scrack_env.push((sc * inv_hop).sqrt());
    mid_env.push((sm * inv_hop).sqrt());
    high_env.push((sh * inv_hop).sqrt());
  }

  let radius = 10usize;
  let full_on = build_sharp_onset(&full_env, radius);
  let kick_on = build_sharp_onset(&kick_env, radius);
  let sbody_on = build_sharp_onset(&sbody_env, radius);
  let scrack_on = build_sharp_onset(&scrack_env, radius);

  let mean_of = |v: &[f64]| v.iter().sum::<f64>() / v.len().max(1) as f64;
  let m_full = mean_of(&full_on);
  let m_kick = mean_of(&kick_on);
  let m_sbody = mean_of(&sbody_on);
  let m_scrack = mean_of(&scrack_on);

  let nf_inv = 1.0 / m_full.max(1e-9);
  let nk_inv = 1.0 / m_kick.max(1e-9);
  let nsb_inv = 1.0 / m_sbody.max(1e-9);
  let nsc_inv = 1.0 / m_scrack.max(1e-9);

  let nf: Vec<f64> = full_on.iter().map(|&v| v * nf_inv).collect();
  let nk: Vec<f64> = kick_on.iter().map(|&v| v * nk_inv).collect();
  let ns: Vec<f64> = (0..frames)
    .map(|f| {
      let b_part = if m_sbody > 1e-9 { 0.45 * sbody_on[f] * nsb_inv } else { 0.0 };
      let c_part = if m_scrack > 1e-9 { 0.55 * scrack_on[f] * nsc_inv } else { 0.0 };
      b_part + c_part
    })
    .collect();

  let has_kick_band = m_full > 1e-6 && m_kick > m_full * 0.08;
  let has_snare_band = m_full > 1e-6 && (m_sbody + m_scrack) > m_full * 0.08;
  let has_drum_bands = has_kick_band && has_snare_band;

  // Взвешивание секций по активности ударных (~2 сек скользящее окно)
  let weights: Vec<f64> = if has_drum_bands {
    let win = (frame_rate * 1.0).round() as usize;
    let mut pref = Vec::with_capacity(frames + 1);
    pref.push(0.0f64);
    for f in 0..frames {
      pref.push(pref[f] + 0.5 * nk[f] + 0.5 * ns[f]);
    }
    let mut act = Vec::with_capacity(frames);
    for f in 0..frames {
      let s = f.saturating_sub(win);
      let e = (f + win + 1).min(frames);
      act.push((pref[e] - pref[s]) / (e - s).max(1) as f64);
    }
    let mut sorted = act.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let p75 = sorted[(sorted.len() * 75 / 100).min(sorted.len() - 1)];
    if p75 > 1e-6 {
      act
        .into_iter()
        .map(|a| 0.15 + 0.85 * (a / p75).clamp(0.0, 1.0))
        .collect()
    } else {
      vec![1.0; frames]
    }
  } else {
    vec![1.0; frames]
  };

  let drum_on: Vec<f64> = (0..frames)
    .map(|f| {
      weights[f]
        * if has_drum_bands {
          0.45 * nk[f] + 0.55 * ns[f]
        } else {
          nf[f]
        }
    })
    .collect();
  let snare_w: Vec<f64> = (0..frames).map(|f| weights[f] * ns[f]).collect();

  let search_min = ((frame_rate * 60.0 / range_max).floor() as usize).max(2);
  let search_max = ((frame_rate * 60.0 / range_min).ceil() as usize).min(frames / 2);
  let max_lag = ((4.2 * frame_rate * 60.0 / range_min).ceil() as usize).min(frames / 2);

  let mut bpm = (0.5 * (range_min + range_max)).clamp(range_min, range_max);
  if max_lag > search_min && search_max >= search_min {
    let autocorr = |sig: &[f64]| -> Vec<f64> {
      let m = mean_of(sig);
      let var: f64 = sig.iter().map(|v| (v - m) * (v - m)).sum::<f64>().max(1e-12);
      let mut out = vec![0.0f64; max_lag + 1];
      for lag in search_min..=max_lag {
        let mut acc = 0.0f64;
        let len = frames - lag;
        for f in 0..len {
          acc += (sig[f] - m) * (sig[f + lag] - m);
        }
        let scale = frames as f64 / len.max(1) as f64;
        out[lag] = (acc * scale / var).max(0.0);
      }
      out
    };
    let corr_drum = autocorr(&drum_on);
    let corr_snare = if has_snare_band { autocorr(&snare_w) } else { Vec::new() };
    let sample_corr = |c: &[f64], lag_f: f64| -> f64 {
      if c.is_empty() || lag_f < search_min as f64 || lag_f >= max_lag as f64 {
        return 0.0;
      }
      let i0 = lag_f.floor() as usize;
      let frac = lag_f - i0 as f64;
      c[i0] * (1.0 - frac) + c[i0 + 1] * frac
    };
    let mut lag_score = vec![0.0f64; max_lag + 1];
    let mut best_lag = search_min;
    for lag in search_min..=search_max {
      let lf = lag as f64;
      let mut sc = 0.70 * sample_corr(&corr_drum, lf)
        + 1.00 * sample_corr(&corr_drum, 2.0 * lf)
        + 0.85 * sample_corr(&corr_drum, 4.0 * lf);
      if has_snare_band {
        sc += 0.80 * sample_corr(&corr_snare, 2.0 * lf)
          + 0.60 * sample_corr(&corr_snare, 4.0 * lf);
      }
      lag_score[lag] = sc;
      if sc > lag_score[best_lag] {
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
        lag_f += (0.5 * (a - c) / denom).clamp(-0.5, 0.5);
      }
    }
    bpm = 60.0 * frame_rate / lag_f;
    while bpm < range_min {
      bpm *= 2.0;
    }
    while bpm > range_max {
      bpm /= 2.0;
    }
    bpm = bpm.clamp(range_min, range_max);
  }

  // Разреженный список активных фреймов для быстрого тактового сворачивания
  let active: Vec<(f64, f64, f64, f64)> = (0..frames)
    .filter(|&f| nk[f] > 0.08 || ns[f] > 0.08 || nf[f] > 0.08)
    .map(|f| (f as f64, weights[f] * nk[f], weights[f] * ns[f], weights[f] * nf[f]))
    .collect();

  // Трёхступенчатое уточнение BPM по 4-дольному барабанному шаблону
  let (coarse_bpm, _) = refine_dnb_bpm(&active, frame_rate, bpm, 2.0, 0.05, hop, sr_f, 128, has_drum_bands, range_min, range_max);
  let (mid_bpm, _) = refine_dnb_bpm(&active, frame_rate, coarse_bpm, 0.10, 0.005, hop, sr_f, 192, has_drum_bands, range_min, range_max);
  let (mut fine_bpm, mut best_score) = refine_dnb_bpm(&active, frame_rate, mid_bpm, 0.010, 0.0005, hop, sr_f, 256, has_drum_bands, range_min, range_max);

  // Притягивание к целому или полуцелому BPM, если шаблон почти не теряет контраст
  let rounded = fine_bpm.round();
  if rounded >= range_min && rounded <= range_max && (fine_bpm - rounded).abs() <= 0.12 {
    let (r_score, _, _) = fold_dnb_bar_profile(&active, frame_rate, rounded, hop, sr_f, 256, has_drum_bands);
    if r_score >= 0.94 * best_score {
      fine_bpm = rounded;
      best_score = r_score;
    }
  } else {
    let half = (fine_bpm * 2.0).round() / 2.0;
    if half >= range_min && half <= range_max && (fine_bpm - half).abs() <= 0.06 {
      let (h_score, _, _) = fold_dnb_bar_profile(&active, frame_rate, half, hop, sr_f, 256, has_drum_bands);
      if h_score >= 0.96 * best_score {
        fine_bpm = half;
        best_score = h_score;
      }
    }
  }
  bpm = fine_bpm;

  // Проверка bpm_hint
  if let Some(hint) = bpm_hint.filter(|v| v.is_finite() && *v > 0.0) {
    let mut h = hint;
    while h < range_min {
      h *= 2.0;
    }
    while h > range_max {
      h /= 2.0;
    }
    if h >= range_min && h <= range_max {
      let (hint_raw_score, _, _) = fold_dnb_bar_profile(&active, frame_rate, h, hop, sr_f, 256, has_drum_bands);
      if (h - bpm).abs() <= 0.04 && hint_raw_score >= 0.99 * best_score {
        bpm = h;
      } else {
        let (hc, _) = refine_dnb_bpm(&active, frame_rate, h, 1.0, 0.05, hop, sr_f, 128, has_drum_bands, range_min, range_max);
        let (hm, _) = refine_dnb_bpm(&active, frame_rate, hc, 0.10, 0.005, hop, sr_f, 192, has_drum_bands, range_min, range_max);
        let (hf, h_score) = refine_dnb_bpm(&active, frame_rate, hm, 0.010, 0.0005, hop, sr_f, 256, has_drum_bands, range_min, range_max);
        if h_score > best_score * 1.02 {
          bpm = hf;
        }
      }
    }
  }

  let (final_score, mut bar_phase_ms, score_plus2) =
    fold_dnb_bar_profile(&active, frame_rate, bpm, hop, sr_f, 256, has_drum_bands);
  let bar_ms = 240_000.0 / bpm;

  // Для симметричных паттернов (кик на 1 и 3) выбираем половину такта по дропам
  if score_plus2 >= 0.85 * final_score {
    bar_phase_ms = disambiguate_dnb_bar_half(&sub_env, &full_env, frame_rate, bpm, bar_phase_ms);
  }
  if bar_ms - bar_phase_ms <= 20.0 {
    bar_phase_ms = 0.0;
  }

  TempoAnalysis {
    bpm,
    phase_ms: bar_phase_ms,
    beat_contrast: (final_score / 3.0).max(1.0),
    frame_rate,
    sub_env,
    mid_env,
    high_env,
    full_env,
    bar_aligned: true,
  }
}

/// Находит фазу первого бита в мс:
/// - складывает onset-огибающую `phase_env` и линейную саб-мощность `sub_env^2` (< 140 Гц);
/// - при наличии бочки проверяет противоположную половину бита (±55 мс) и переключается,
///   если линейная мощность тела кика там заметно выше (> 1.45×), устраняя лок на off-beat бас;
/// - убирает wrap-around у 0 мс (если фаза оказалась в пределах 20 мс от `beat_ms`, возвращает `0.0`).
fn detect_beat_phase_ms(
  phase_env: &[f64],
  sub_env: &[f64],
  has_kick_band: bool,
  frame_rate: f64,
  sr_f: f64,
  hop: usize,
  bpm: f64,
) -> f64 {
  if !(bpm.is_finite()) || bpm <= 0.0 || phase_env.is_empty() {
    return 0.0;
  }
  let bins = 192usize;
  let beat_ms = 60_000.0 / bpm;
  let period_frames = frame_rate * 60.0 / bpm;
  if !(period_frames.is_finite()) || period_frames <= 0.0 {
    return 0.0;
  }

  let mut h_ph = vec![0.0f64; bins];
  let mut h_sub = vec![0.0f64; bins];
  for (idx, &v) in phase_env.iter().enumerate() {
    let phase = ((idx as f64) % period_frames) / period_frames;
    let b = ((phase * bins as f64) as usize).min(bins - 1);
    if v > 0.0 {
      h_ph[b] += v;
    }
    if let Some(&sv) = sub_env.get(idx) {
      h_sub[b] += sv * sv;
    }
  }

  let mut sm_ph = vec![0.0f64; bins];
  for i in 0..bins {
    sm_ph[i] = h_ph[i] + 0.5 * h_ph[(i + bins - 1) % bins] + 0.5 * h_ph[(i + 1) % bins];
  }

  let mut bi = 0usize;
  let mut peak = f64::NEG_INFINITY;
  for (i, &v) in sm_ph.iter().enumerate() {
    if v > peak {
      peak = v;
      bi = i;
    }
  }
  if !(peak > 0.0) {
    return 0.0;
  }

  if has_kick_band && !sub_env.is_empty() {
    let body_win = ((120.0 / beat_ms) * bins as f64).round().max(4.0) as usize;
    let body_power = |b_idx: usize| -> f64 {
      let mut acc = 0.0f64;
      for d in 0..body_win {
        acc += h_sub[(b_idx + d) % bins];
      }
      acc / body_win as f64
    };
    let p_main = body_power(bi);
    let opp_center = (bi + bins / 2) % bins;
    let opp_rad = ((55.0 / beat_ms) * bins as f64).round().max(3.0) as usize;
    let mut opp_idx = opp_center;
    let mut opp_peak = f64::NEG_INFINITY;
    for d in -(opp_rad as isize)..=(opp_rad as isize) {
      let idx = (opp_center as isize + d).rem_euclid(bins as isize) as usize;
      if sm_ph[idx] > opp_peak {
        opp_peak = sm_ph[idx];
        opp_idx = idx;
      }
    }
    let p_opp = body_power(opp_idx);
    if p_opp > p_main * 1.45 && sm_ph[opp_idx] >= 0.30 * sm_ph[bi] {
      bi = opp_idx;
    }
  }

  let a = sm_ph[(bi + bins - 1) % bins];
  let b = sm_ph[bi];
  let c = sm_ph[(bi + 1) % bins];
  let denom = a - 2.0 * b + c;
  let off = if denom.abs() > 1e-12 {
    (0.5 * (a - c) / denom).clamp(-0.5, 0.5)
  } else {
    0.0
  };
  let raw_phase_ms = ((bi as f64 + off).rem_euclid(bins as f64)) / bins as f64 * beat_ms;
  let hop_half_ms = 0.5 * hop as f64 / sr_f * 1000.0;
  let mut phase_ms = (raw_phase_ms - hop_half_ms).rem_euclid(beat_ms);
  if beat_ms - phase_ms <= 20.0 {
    phase_ms = 0.0;
  }
  phase_ms
}

/// Определяет смещение сильной доли такта (Bar 1, Beat 1): `r ∈ {0, 1, 2, 3}`.
/// Работает напрямую по линейным огибающим (без `.powf(0.6)` компрессии волны),
/// выделяя структурные дропы на 4/8/16/32 бита, бэкбит снэйра и первый вход бочки.
fn detect_downbeat_offset(
  sub_env: &[f64],
  mid_env: &[f64],
  high_env: &[f64],
  full_env: &[f64],
  frame_rate: f64,
  bpm: f64,
  beat_phase_ms: f64,
) -> usize {
  let frames = full_env.len();
  if frames == 0 || frame_rate <= 0.0 || !bpm.is_finite() || bpm <= 0.0 {
    return 0;
  }
  let beat_ms = 60_000.0 / bpm;
  let duration_ms = frames as f64 / frame_rate * 1000.0;
  let num_beats = ((duration_ms - beat_phase_ms) / beat_ms).floor().max(0.0) as usize;
  if num_beats < 8 {
    return 0;
  }

  let mut b_low = vec![0.0f64; num_beats];
  let mut b_mid = vec![0.0f64; num_beats];
  let mut b_high = vec![0.0f64; num_beats];
  let mut b_tot = vec![0.0f64; num_beats];
  let n_frames = frames as isize;

  for k in 0..num_beats {
    let t = beat_phase_ms + k as f64 * beat_ms;
    let i0 = (((t - 0.05 * beat_ms) / 1000.0) * frame_rate).floor() as isize;
    let i1 = (((t + 0.25 * beat_ms) / 1000.0) * frame_rate).ceil() as isize;
    let s = i0.clamp(0, n_frames - 1) as usize;
    let e = i1.clamp(s as isize + 1, n_frames) as usize;
    let mut sl = 0.0;
    let mut sm = 0.0;
    let mut sh = 0.0;
    let mut st = 0.0;
    for j in s..e {
      sl += sub_env[j];
      sm += mid_env[j];
      sh += high_env[j];
      st += full_env[j];
    }
    let cnt = (e - s).max(1) as f64;
    b_low[k] = sl / cnt;
    b_mid[k] = sm / cnt;
    b_high[k] = sh / cnt;
    b_tot[k] = st / cnt;
  }

  let mut sorted_tot = b_tot.clone();
  sorted_tot.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
  let p85_tot = sorted_tot[(sorted_tot.len() * 85 / 100).min(sorted_tot.len() - 1)].max(1e-9);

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
    if span <= 1e-12 {
      return [0.0; 4];
    }
    let conf = ((max_v - mean_v) / (span * 0.45 + 1e-9)).min(1.0)
      * (span / (mean_v.abs() * 0.18 + 1e-9)).clamp(0.0, 1.0);
    for v in &mut scores {
      *v = ((*v - min_v) / span) * conf;
    }
    scores
  };

  // Префиксные суммы для O(N) подсчёта переходов на окнах 4/8/16/32 бита.
  let mut pref_low = Vec::with_capacity(num_beats + 1);
  let mut pref_tot = Vec::with_capacity(num_beats + 1);
  pref_low.push(0.0f64);
  pref_tot.push(0.0f64);
  for k in 0..num_beats {
    pref_low.push(pref_low[k] + b_low[k]);
    pref_tot.push(pref_tot[k] + b_tot[k]);
  }
  let has_low = p90_low > 0.01;

  // 1) Structural Phrase Drops (4, 8, 16, 32 бита)
  let mut drop_raw = [0.0f64; 4];
  for &(w, wt) in &[(4usize, 0.45f64), (8, 0.75), (16, 1.0), (32, 1.3)] {
    if num_beats <= w * 2 {
      continue;
    }
    let inv_w = 1.0 / w as f64;
    for k in w..num_beats - w {
      let prev_l = (pref_low[k] - pref_low[k - w]) * inv_w;
      let next_l = (pref_low[k + w] - pref_low[k]) * inv_w;
      let prev_t = (pref_tot[k] - pref_tot[k - w]) * inv_w;
      let next_t = (pref_tot[k + w] - pref_tot[k]) * inv_w;
      let jl = (next_l - prev_l).max(0.0);
      let jt = (next_t - prev_t).max(0.0);
      let onset_ok = if has_low {
        b_low[k] >= p90_low * 0.40 && b_low[k] > b_low[k - 1] * 1.20
      } else {
        b_tot[k] >= p85_tot * 0.40 && b_tot[k] > b_tot[k - 1] * 1.20
      };
      if !onset_ok {
        continue;
      }
      // Отсекаем преддроповую сбивку на 4-й доле, если следующий бит прыгает заметно сильнее.
      if k + 1 < num_beats && (b_low[k + 1] - b_low[k]) > (b_low[k] - b_low[k - 1]) * 1.25 {
        continue;
      }
      drop_raw[k % 4] += wt * (1.5 * jl + 0.5 * jt);
    }
  }
  let drops = norm_with_conf(drop_raw);

  // 2) Backbeat Snare/Clap + 2-step Kick Pattern (для DnB >= 150 BPM).
  let mut snare_ratio = [0.0f64; 4];
  let mut mean_low = [0.0f64; 4];
  let mut cnt = [0usize; 4];
  for k in 0..num_beats {
    if b_tot[k] < p85_tot * 0.35 {
      continue;
    }
    if has_low && b_low[k] < p90_low * 0.25 {
      continue;
    }
    let r = k % 4;
    snare_ratio[r] += (b_mid[k] + b_high[k]) / (b_low[k] + 0.05);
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

  // 3) First Strong Kick Entry (с проверкой устойчивого продолжения в следующем такте)
  let mut first = [0.0f64; 4];
  let mut first_idx: Option<usize> = None;
  let ref_arr = if has_low { &b_low } else { &b_tot };
  let thresh = if has_low { p90_low * 0.35 } else { p85_tot * 0.35 };
  for k in 0..num_beats {
    if ref_arr[k] >= thresh {
      let mut active_next = 0;
      for step in 1..=3 {
        if k + step < num_beats && b_tot[k + step] >= p85_tot * 0.22 {
          active_next += 1;
        }
      }
      if active_next >= 2 {
        first[k % 4] = 1.0;
        first_idx = Some(k);
        break;
      }
    }
  }

  let starts_at_zero = first_idx.is_some_and(|k| k <= 1);
  let mut best_r = 0usize;
  let mut best_score = f64::NEG_INFINITY;
  for r in 0..4 {
    let score = if bpm >= 150.0 {
      0.38 * drops[r] + 0.20 * backbeat[r] + 0.22 * two_step_kick[r] + 0.20 * first[r]
    } else if starts_at_zero {
      0.45 * drops[r] + 0.15 * backbeat[r] + 0.40 * first[r]
    } else {
      0.48 * drops[r] + 0.20 * backbeat[r] + 0.32 * first[r]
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

/// Упрощённый K-weighted high-shelf биквад (+4 dB @ 1500 Гц) для расчёта интегрированного LUFS.
fn k_weight_high_shelf(sr_f: f64) -> Biquad {
  let db_gain = 4.0f64;
  let freq = 1500.0f64;
  let q = 0.7071f64;
  let a = 10.0f64.powf(db_gain / 40.0);
  let w0 = 2.0 * std::f64::consts::PI * (freq / sr_f).clamp(0.0001, 0.49);
  let (sin, cos) = w0.sin_cos();
  let alpha = sin / (2.0 * q);
  let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
  let b0 = a * ((a + 1.0) + (a - 1.0) * cos + two_sqrt_a_alpha);
  let b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cos);
  let b2 = a * ((a + 1.0) + (a - 1.0) * cos - two_sqrt_a_alpha);
  let a0 = (a + 1.0) - (a - 1.0) * cos + two_sqrt_a_alpha;
  let a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cos);
  let a2 = (a + 1.0) - (a - 1.0) * cos - two_sqrt_a_alpha;
  Biquad {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
    x1: 0.0,
    x2: 0.0,
    y1: 0.0,
    y2: 0.0,
  }
}

/// Приближённый EBU R128 integrated loudness (LUFS) для моно-сигнала.
fn compute_lufs_integrated(samples: &[f32], sr: u32) -> f32 {
  if samples.is_empty() || sr == 0 {
    return -60.0;
  }
  let sr_f = f64::from(sr);
  let mut hp = Biquad::new("hp", 38.0, 0.5, sr_f);
  let mut shelf = k_weight_high_shelf(sr_f);

  let block_len = ((0.400 * sr_f).round() as usize).max(1);
  let hop_len = ((0.100 * sr_f).round() as usize).max(1);
  if samples.len() < block_len {
    let mean_sq: f64 = samples
      .iter()
      .map(|&s| {
        let y = shelf.process(hp.process(f64::from(s)));
        y * y
      })
      .sum::<f64>()
      / samples.len().max(1) as f64;
    let lufs = -0.691 + 10.0 * mean_sq.max(1e-12).log10();
    return lufs.clamp(-60.0, 0.0) as f32;
  }

  let mut filtered_sq = Vec::with_capacity(samples.len());
  for &s in samples {
    let y = shelf.process(hp.process(f64::from(s)));
    filtered_sq.push(y * y);
  }

  let mut block_powers = Vec::new();
  let mut prefix = Vec::with_capacity(filtered_sq.len() + 1);
  prefix.push(0.0f64);
  for &v in &filtered_sq {
    prefix.push(prefix.last().unwrap() + v);
  }

  let mut start = 0usize;
  while start + block_len <= filtered_sq.len() {
    let mean_sq = (prefix[start + block_len] - prefix[start]) / block_len as f64;
    let lufs = -0.691 + 10.0 * mean_sq.max(1e-12).log10();
    if lufs > -70.0 {
      block_powers.push(mean_sq);
    }
    start += hop_len;
  }
  if block_powers.is_empty() {
    return -60.0;
  }
  let mean_abs = block_powers.iter().sum::<f64>() / block_powers.len() as f64;
  let rel_gate_power = mean_abs * 10.0f64.powf(-10.0 / 10.0);
  let mut sum_rel = 0.0f64;
  let mut cnt_rel = 0usize;
  for &p in &block_powers {
    if p >= rel_gate_power {
      sum_rel += p;
      cnt_rel += 1;
    }
  }
  let final_power = if cnt_rel > 0 { sum_rel / cnt_rel as f64 } else { mean_abs };
  let lufs = -0.691 + 10.0 * final_power.max(1e-12).log10();
  lufs.clamp(-60.0, 0.0) as f32
}

/// Вычисляет 32-точечную кривую музыкальной энергии (0..1) и сводки для intro / body / outro.
fn compute_energy_features(
  sub_env: &[f64],
  mid_env: &[f64],
  high_env: &[f64],
  full_env: &[f64],
) -> (f32, f32, f32, Vec<f32>) {
  let n = full_env.len();
  if n < 8 {
    return (0.5, 0.5, 0.5, vec![0.5; 32]);
  }
  let onset = build_adaptive_onset(full_env);
  let mut curve = Vec::with_capacity(32);

  for i in 0..32 {
    let s = (i * n) / 32;
    let e = (((i + 1) * n) / 32).max(s + 1).min(n);
    let len = (e - s).max(1) as f64;
    let m_onset: f64 = onset[s..e].iter().sum::<f64>() / len;
    let m_sub: f64 = sub_env[s..e].iter().sum::<f64>() / len;
    let m_mid: f64 = mid_env[s..e].iter().sum::<f64>() / len;
    let m_high: f64 = high_env[s..e].iter().sum::<f64>() / len;
    let m_full: f64 = full_env[s..e].iter().sum::<f64>() / len;
    let peak_full: f64 = full_env[s..e].iter().cloned().fold(0.0f64, f64::max).max(1e-6);

    // Фиксированные калиброванные шкалы, чтобы тихий эмбиент оставался ~0.2, а плотный пик ~0.85.
    let onset_n = (m_onset / 0.14).clamp(0.0, 1.0);
    let mh_n = ((m_mid * 0.7 + m_high * 1.1) / 0.22).clamp(0.0, 1.0);
    let sub_n = (m_sub / 0.22).clamp(0.0, 1.0);
    let density_n = (m_full / peak_full).clamp(0.0, 1.0);

    let score = (0.35 * onset_n + 0.30 * mh_n + 0.20 * sub_n + 0.15 * density_n).clamp(0.0, 1.0);
    curve.push((score * 1000.0).round() as f32 / 1000.0);
  }

  let intro = curve[..5].iter().sum::<f32>() / 5.0;
  let outro = curve[27..].iter().sum::<f32>() / 5.0;
  let mut mid_vals = curve[4..28].to_vec();
  mid_vals.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
  let p75_idx = ((mid_vals.len() as f32) * 0.75).floor() as usize;
  let body = mid_vals[p75_idx.min(mid_vals.len() - 1)];
  (body, intro, outro, curve)
}

/// 32-мерный отпечаток грува: 16 шестнадцатых долей для саб/бочки + 16 для середины/верха,
/// выровненные по `first_beat_ms` и `bpm`.
fn compute_groove_fingerprint(
  sub_env: &[f64],
  mid_env: &[f64],
  high_env: &[f64],
  frame_rate: f64,
  bpm: f64,
  first_beat_ms: f64,
) -> Vec<f32> {
  let n = sub_env.len().min(mid_env.len()).min(high_env.len());
  if n < 16 || !bpm.is_finite() || bpm <= 0.0 || !frame_rate.is_finite() || frame_rate <= 0.0 {
    return vec![0.0; 32];
  }
  let bar_ms = 240_000.0 / bpm;
  let mut kick = [0.0f64; 16];
  let mut perc = [0.0f64; 16];

  let start = ((n as f64) * 0.15).floor() as usize;
  let end = ((n as f64) * 0.85).ceil() as usize;
  for f in start.min(n)..end.min(n) {
    let t_ms = (f as f64 / frame_rate) * 1000.0;
    let phase = (t_ms - first_beat_ms).rem_euclid(bar_ms) / bar_ms;
    let bin = ((phase * 16.0) as usize).min(15);
    kick[bin] += sub_env[f];
    perc[bin] += mid_env[f] * 0.65 + high_env[f] * 0.35;
  }

  let l2_norm = |arr: &mut [f64]| {
    let norm = arr.iter().map(|v| v * v).sum::<f64>().sqrt();
    if norm > 1e-9 {
      for v in arr.iter_mut() {
        *v /= norm;
      }
    }
  };
  l2_norm(&mut kick);
  l2_norm(&mut perc);

  let mut out = Vec::with_capacity(32);
  for v in kick {
    out.push(v as f32);
  }
  for v in perc {
    out.push(v as f32);
  }
  let total_norm = out.iter().map(|v| (*v as f64) * (*v as f64)).sum::<f64>().sqrt();
  if total_norm > 1e-9 {
    for v in &mut out {
      *v = (*v as f64 / total_norm) as f32;
    }
  }
  out
}

/// 31-мерный вектор тембра (13 MFCC mean + 13 MFCC std + centroid + flatness + 3 band ratios)
/// через `rustfft` на равномерной выборке до 240 фреймов из середины трека (15%..85%).
fn compute_timbre_vector(samples: &[f32], sr: u32) -> Vec<f32> {
  use rustfft::{num_complex::Complex, FftPlanner};
  const FFT_SIZE: usize = 1024;
  const N_MELS: usize = 26;
  const N_MFCC: usize = 13;
  const MAX_FRAMES: usize = 240;

  if samples.len() < FFT_SIZE * 2 || sr == 0 {
    return Vec::new();
  }
  let sr_f = f64::from(sr);
  let nyquist = sr_f * 0.5;
  let start = (samples.len() as f64 * 0.15).floor() as usize;
  let end = (samples.len() as f64 * 0.85).ceil() as usize;
  let usable = end.saturating_sub(start).saturating_sub(FFT_SIZE);
  if usable == 0 {
    return Vec::new();
  }
  let num_frames = (usable / (FFT_SIZE / 2)).max(1).min(MAX_FRAMES);
  let step = if num_frames > 1 { usable / (num_frames - 1) } else { 0 };

  let mut window = [0.0f32; FFT_SIZE];
  for i in 0..FFT_SIZE {
    window[i] = 0.5 * (1.0 - (2.0 * std::f32::consts::PI * i as f32 / (FFT_SIZE - 1) as f32).cos());
  }

  let hz_to_mel = |hz: f64| 2595.0 * (1.0 + hz / 700.0).log10();
  let mel_to_hz = |mel: f64| 700.0 * (10.0f64.powf(mel / 2595.0) - 1.0);
  let mel_lo = hz_to_mel(40.0);
  let mel_hi = hz_to_mel(nyquist.max(100.0));
  let mut mel_bins = [0usize; N_MELS + 2];
  for i in 0..(N_MELS + 2) {
    let mel = mel_lo + (mel_hi - mel_lo) * (i as f64) / ((N_MELS + 1) as f64);
    let hz = mel_to_hz(mel);
    let bin = ((FFT_SIZE + 1) as f64 * hz / sr_f).floor() as usize;
    mel_bins[i] = bin.min(FFT_SIZE / 2);
  }

  let mut planner = FftPlanner::<f32>::new();
  let fft = planner.plan_fft_forward(FFT_SIZE);
  let mut buf = vec![Complex::new(0.0f32, 0.0f32); FFT_SIZE];
  let half = FFT_SIZE / 2;
  let mut mag = vec![0.0f64; half + 1];

  let mut mfcc_sum = [0.0f64; N_MFCC];
  let mut mfcc_sq = [0.0f64; N_MFCC];
  let mut centroid_sum = 0.0f64;
  let mut flatness_sum = 0.0f64;
  let mut band_sum = [0.0f64; 3];
  let mut count = 0usize;

  for fi in 0..num_frames {
    let s0 = start + fi * step;
    if s0 + FFT_SIZE > samples.len() {
      break;
    }
    for i in 0..FFT_SIZE {
      buf[i] = Complex::new(samples[s0 + i] * window[i], 0.0);
    }
    fft.process(&mut buf);

    let mut mag_sum = 0.0f64;
    let mut log_mag_sum = 0.0f64;
    let mut freq_mag_sum = 0.0f64;
    let mut b_lo = 0.0f64;
    let mut b_mid = 0.0f64;
    let mut b_hi = 0.0f64;
    for k in 0..=half {
      let re = f64::from(buf[k].re);
      let im = f64::from(buf[k].im);
      let p = re * re + im * im;
      let m = p.sqrt();
      mag[k] = p;
      mag_sum += m;
      log_mag_sum += (m + 1e-9).ln();
      let freq = k as f64 * sr_f / FFT_SIZE as f64;
      freq_mag_sum += freq * m;
      if freq < 250.0 {
        b_lo += p;
      } else if freq < 2000.0 {
        b_mid += p;
      } else {
        b_hi += p;
      }
    }
    if mag_sum <= 1e-9 {
      continue;
    }
    let centroid = (freq_mag_sum / mag_sum) / nyquist.max(1.0);
    let geo = (log_mag_sum / (half + 1) as f64).exp();
    let arith = mag_sum / (half + 1) as f64;
    let flatness = (geo / arith.max(1e-9)).clamp(0.0, 1.0);
    let b_tot = (b_lo + b_mid + b_hi).max(1e-9);
    centroid_sum += centroid.clamp(0.0, 1.0);
    flatness_sum += flatness;
    band_sum[0] += b_lo / b_tot;
    band_sum[1] += b_mid / b_tot;
    band_sum[2] += b_hi / b_tot;

    let mut log_mel = [0.0f64; N_MELS];
    for m in 0..N_MELS {
      let left = mel_bins[m];
      let center = mel_bins[m + 1].max(left + 1);
      let right = mel_bins[m + 2].max(center + 1).min(half);
      let mut e = 0.0f64;
      for k in left..center {
        let w = (k - left) as f64 / (center - left).max(1) as f64;
        e += mag[k] * w;
      }
      for k in center..=right {
        let w = (right - k) as f64 / (right - center).max(1) as f64;
        e += mag[k] * w;
      }
      log_mel[m] = (e + 1e-9).ln();
    }

    for c in 0..N_MFCC {
      let mut acc = 0.0f64;
      for m in 0..N_MELS {
        let angle = std::f64::consts::PI * (c as f64) * (m as f64 + 0.5) / N_MELS as f64;
        acc += log_mel[m] * angle.cos();
      }
      mfcc_sum[c] += acc;
      mfcc_sq[c] += acc * acc;
    }
    count += 1;
  }

  if count == 0 {
    return Vec::new();
  }
  let inv = 1.0 / count as f64;
  let mut out = Vec::with_capacity(31);
  for c in 0..N_MFCC {
    out.push((mfcc_sum[c] * inv) as f32);
  }
  for c in 0..N_MFCC {
    let mean = mfcc_sum[c] * inv;
    let var = (mfcc_sq[c] * inv - mean * mean).max(0.0);
    out.push(var.sqrt() as f32);
  }
  out.push((centroid_sum * inv) as f32);
  out.push((flatness_sum * inv) as f32);
  out.push((band_sum[0] * inv) as f32);
  out.push((band_sum[1] * inv) as f32);
  out.push((band_sum[2] * inv) as f32);
  out
}

/// Оценка длины миксабельных интро/аутро в 4-дольных тактах (по уровню `mid_env` относительно p85).
fn compute_mixable_bars(
  mid_env: &[f64],
  frame_rate: f64,
  bpm: f64,
  first_beat_ms: f64,
) -> (Option<f32>, Option<f32>) {
  if mid_env.len() < 16 || !bpm.is_finite() || bpm <= 0.0 || !frame_rate.is_finite() || frame_rate <= 0.0 {
    return (None, None);
  }
  let bar_ms = 240_000.0 / bpm;
  let dur_ms = (mid_env.len() as f64 / frame_rate) * 1000.0;
  let total_bars = ((dur_ms - first_beat_ms).max(0.0) / bar_ms).floor() as usize;
  if total_bars < 8 {
    return (None, None);
  }
  let mut bar_mid = vec![0.0f64; total_bars];
  let mut bar_cnt = vec![0usize; total_bars];
  for (f, &v) in mid_env.iter().enumerate() {
    let t_ms = (f as f64 / frame_rate) * 1000.0;
    if t_ms < first_beat_ms {
      continue;
    }
    let b = ((t_ms - first_beat_ms) / bar_ms).floor() as usize;
    if b < total_bars {
      bar_mid[b] += v;
      bar_cnt[b] += 1;
    }
  }
  for b in 0..total_bars {
    if bar_cnt[b] > 0 {
      bar_mid[b] /= bar_cnt[b] as f64;
    }
  }
  let mut sorted = bar_mid.clone();
  sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
  let p85 = sorted[((sorted.len() as f64) * 0.85).floor() as usize].max(1e-9);
  let thresh = p85 * 0.78;

  let intro_bars = bar_mid.iter().take(64).take_while(|&&v| v < thresh).count() as f32;
  let outro_bars = bar_mid.iter().rev().take(64).take_while(|&&v| v < thresh).count() as f32;
  (Some(intro_bars), Some(outro_bars))
}

/// Чистая функция разбора декодированных сэмплов (для тестов и команды).
#[cfg(test)]
pub fn analyze_samples(path: &str, samples: &[f32], sr: u32, file_size: u64, modified_ms: u64) -> TrackAnalysis {
  analyze_samples_with_hint(path, samples, sr, file_size, modified_ms, None)
}

/// Убирает паразитные сотые доли у автоопределённого BPM (например, 172.01 → 172.0).
fn clean_detected_bpm(bpm: f64) -> f64 {
  if !bpm.is_finite() || bpm <= 0.0 {
    return bpm;
  }
  let nearest_int = bpm.round();
  if (bpm - nearest_int).abs() <= 0.08 {
    return nearest_int;
  }
  let nearest_half = (bpm * 2.0).round() / 2.0;
  if (bpm - nearest_half).abs() <= 0.04 {
    return nearest_half;
  }
  (bpm * 10.0).round() / 10.0
}

/// Как [`analyze_samples`], с необязательным BPM, диапазоном поиска и профилем анализа.
pub fn analyze_samples_with_options(
  path: &str,
  samples: &[f32],
  sr: u32,
  file_size: u64,
  modified_ms: u64,
  bpm_hint: Option<f64>,
  bpm_min: Option<f64>,
  bpm_max: Option<f64>,
  analysis_profile: Option<&str>,
) -> TrackAnalysis {
  analyze_samples_with_fixed_grid(
    path,
    samples,
    sr,
    file_size,
    modified_ms,
    bpm_hint,
    bpm_min,
    bpm_max,
    analysis_profile,
    None,
    None,
  )
}

/// Как [`analyze_samples_with_options`], с возможностью зафиксировать вручную
/// выставленную сетку (`fixed_bpm` и/или `fixed_first_beat_ms`), чтобы пересчёт
/// структуры и фич шёл строго под текущую сетку пользователя.
#[allow(clippy::too_many_arguments)]
pub fn analyze_samples_with_fixed_grid(
  path: &str,
  samples: &[f32],
  sr: u32,
  file_size: u64,
  modified_ms: u64,
  bpm_hint: Option<f64>,
  bpm_min: Option<f64>,
  bpm_max: Option<f64>,
  analysis_profile: Option<&str>,
  fixed_bpm: Option<f64>,
  fixed_first_beat_ms: Option<f64>,
) -> TrackAnalysis {
  let effective_hint = fixed_bpm.filter(|v| v.is_finite() && *v > 0.0).or(bpm_hint);
  let profile = analysis_profile.unwrap_or("auto");
  let (range_min, range_max, _) = normalize_bpm_range(bpm_min, bpm_max);
  let use_high_bpm_directly = profile == "high_bpm" || (profile != "standard" && range_min >= 148.0);

  let mut tempo = if use_high_bpm_directly {
    let (h_min, h_max) = if profile == "high_bpm" && bpm_min.is_none() && bpm_max.is_none() {
      (155.0, 195.0)
    } else {
      (range_min, range_max)
    };
    detect_high_bpm_tempo_and_phase(samples, sr, effective_hint, h_min, h_max)
  } else {
    let std_tempo = detect_tempo_and_phase(samples, sr, effective_hint, bpm_min, bpm_max);
    if profile != "standard" && std_tempo.bpm >= 152.0 {
      detect_high_bpm_tempo_and_phase(
        samples,
        sr,
        Some(std_tempo.bpm),
        (std_tempo.bpm - 10.0).max(150.0),
        (std_tempo.bpm + 10.0).min(210.0),
      )
    } else {
      std_tempo
    }
  };
  let final_bpm = if let Some(b) = fixed_bpm.filter(|v| v.is_finite() && *v > 0.0) {
    (b * 100.0).round() / 100.0
  } else {
    clean_detected_bpm(tempo.bpm)
  };
  tempo.bpm = final_bpm;
  let waveform_bins = compute_waveform(samples, sr);
  let first_beat_ms = if let Some(fb) = fixed_first_beat_ms.filter(|v| v.is_finite()) {
    fb
  } else if tempo.bar_aligned {
    tempo.phase_ms
  } else {
    let bar_offset = detect_downbeat_offset(
      &tempo.sub_env,
      &tempo.mid_env,
      &tempo.high_env,
      &tempo.full_env,
      tempo.frame_rate,
      tempo.bpm,
      tempo.phase_ms,
    );
    tempo.phase_ms + bar_offset as f64 * (60_000.0 / tempo.bpm)
  };
  let (energy_body, energy_intro, energy_outro, energy_curve) =
    compute_energy_features(&tempo.sub_env, &tempo.mid_env, &tempo.high_env, &tempo.full_env);
  let groove_fingerprint = compute_groove_fingerprint(
    &tempo.sub_env,
    &tempo.mid_env,
    &tempo.high_env,
    tempo.frame_rate,
    tempo.bpm,
    first_beat_ms,
  );
  let lufs_integrated = compute_lufs_integrated(samples, sr);
  let tempo_confidence = ((tempo.beat_contrast - 1.0) / 3.0).clamp(0.0, 1.0) as f32;
  let timbre_vector = compute_timbre_vector(samples, sr);
  let duration_ms = samples.len() as f64 / f64::from(sr.max(1)) * 1000.0;
  let sections = crate::club_structure::detect_club_sections(
    samples,
    sr,
    &tempo.sub_env,
    &tempo.mid_env,
    &tempo.high_env,
    &tempo.full_env,
    tempo.frame_rate,
    tempo.bpm,
    first_beat_ms,
    duration_ms,
  );
  let (raw_intro_bars, raw_outro_bars) =
    compute_mixable_bars(&tempo.mid_env, tempo.frame_rate, tempo.bpm, first_beat_ms);
  let intro_bars = sections
    .first()
    .filter(|s| s.kind == "intro")
    .map(|s| s.bars as f32)
    .or(raw_intro_bars);
  let outro_bars = sections
    .last()
    .filter(|s| s.kind == "outro")
    .map(|s| s.bars as f32)
    .or(raw_outro_bars);
  let features = TrackFeatures {
    energy_body,
    energy_intro,
    energy_outro,
    energy_curve,
    groove_fingerprint,
    lufs_integrated,
    tempo_confidence,
    key_confidence: None,
    timbre_vector,
    intro_bars,
    outro_bars,
  };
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
    duration_ms,
    sample_rate: sr,
    sample_count,
    bpm: final_bpm,
    first_beat_ms: (first_beat_ms * 10.0).round() / 10.0,
    main_cue_ms: None,
    hot_cues: empty_cues(),
    waveform,
    bins_per_second: BINS_PER_SECOND,
    features: Some(features),
    sections,
    manual_edited: false,
  }
}

/// Как [`analyze_samples`], с необязательным BPM из анализа таблицы.
#[cfg(test)]
pub fn analyze_samples_with_hint(
  path: &str,
  samples: &[f32],
  sr: u32,
  file_size: u64,
  modified_ms: u64,
  bpm_hint: Option<f64>,
) -> TrackAnalysis {
  analyze_samples_with_options(path, samples, sr, file_size, modified_ms, bpm_hint, None, None, None)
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
  bpm_min: Option<f64>,
  bpm_max: Option<f64>,
  analysis_profile: Option<String>,
  fixed_bpm: Option<f64>,
  fixed_first_beat_ms: Option<f64>,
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
    let analysis = analyze_samples_with_fixed_grid(
      &path,
      &samples,
      sr,
      size,
      modified,
      bpm_hint,
      bpm_min,
      bpm_max,
      analysis_profile.as_deref(),
      fixed_bpm,
      fixed_first_beat_ms,
    );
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

  #[test]
  fn detects_four_on_the_floor_intro_at_bar_one() {
    let sr = 22050;
    let bpm = 125.0;
    let beat_ms = 60_000.0 / bpm;
    let start_ms = 40.0; // бочка стартует прямо с начала файла
    let seconds = 24.0;
    let n = (seconds * sr as f64) as usize;
    let mut samples = vec![0.0f32; n];
    let total_beats = ((seconds * 1000.0 - start_ms) / beat_ms) as usize;
    for b in 0..total_beats {
      let t = (start_ms + b as f64 * beat_ms) / 1000.0;
      let start = (t * sr as f64) as usize;
      // Ровная прямая бочка на каждую долю
      for i in 0..((0.08 * sr as f64) as usize).min(n.saturating_sub(start)) {
        let e = (-(i as f64) / (0.025 * sr as f64)).exp();
        samples[start + i] += (e * (2.0 * std::f64::consts::PI * 58.0 * i as f64 / sr as f64).sin() * 0.85) as f32;
      }
      // Имитация короткого фила перед дропом (бит 15 — 4-я доля такта)
      if b == 15 {
        for i in 0..((0.05 * sr as f64) as usize).min(n.saturating_sub(start)) {
          let e = (-(i as f64) / (0.02 * sr as f64)).exp();
          samples[start + i] += (e * (2.0 * std::f64::consts::PI * 1200.0 * i as f64 / sr as f64).sin() * 0.7) as f32;
        }
      }
    }

    let a = analyze_samples("intro_kick.flac", &samples, sr, 1, 1);
    assert!(
      a.first_beat_ms < beat_ms * 0.5,
      "expected bar 1 at track start (~{} ms), got {} ms (shifted!)",
      start_ms,
      a.first_beat_ms
    );
  }

  #[test]
  fn respects_custom_bpm_range() {
    let sr = 22050;
    let samples = clicks(174.0, 100.0, 20.0, sr);
    let low = analyze_samples_with_options("fast.flac", &samples, sr, 1, 1, None, Some(70.0), Some(120.0), None);
    assert!(
      low.bpm >= 70.0 && low.bpm <= 120.0 && (low.bpm - 87.0).abs() < 1.0,
      "expected half-time ~87 in 70-120, got {}",
      low.bpm
    );
    let high = analyze_samples_with_options("fast.flac", &samples, sr, 1, 1, None, Some(150.0), Some(190.0), None);
    assert!(
      high.bpm >= 150.0 && high.bpm <= 190.0 && (high.bpm - 174.0).abs() < 1.0,
      "expected ~174 in 150-190, got {}",
      high.bpm
    );
  }

  #[test]
  fn unwraps_kick_at_track_start_without_one_beat_shift() {
    let sr = 22050;
    let samples = clicks(125.0, 0.0, 24.0, sr);
    let a = analyze_samples("zero_start.flac", &samples, sr, 1, 1);
    assert!(
      a.first_beat_ms < 25.0,
      "expected kick at ~0 ms without wrap-around shift, got {} ms",
      a.first_beat_ms
    );
  }

  #[test]
  fn disambiguates_offbeat_transient_against_true_sub_kick() {
    let sr = 22050;
    let bpm = 128.0;
    let beat_ms = 60_000.0 / bpm;
    let seconds = 24.0;
    let n = (seconds * sr as f64) as usize;
    let mut samples = vec![0.0f32; n];
    let total_beats = ((seconds * 1000.0) / beat_ms) as usize;
    for b in 0..total_beats {
      let t_ms = b as f64 * beat_ms;
      let start = ((t_ms / 1000.0) * sr as f64) as usize;
      // Сильный саб-кик (55 Гц, тело ~100 мс) на фазе 0.0
      for i in 0..((0.12 * sr as f64) as usize).min(n.saturating_sub(start)) {
        let e = (-(i as f64) / (0.045 * sr as f64)).exp();
        samples[start + i] += (e * (2.0 * std::f64::consts::PI * 55.0 * i as f64 / sr as f64).sin() * 0.9) as f32;
      }
      // Резкий короткий оффбит-щелчок/хэт на фазе 0.5
      let off_start = (((t_ms + 0.5 * beat_ms) / 1000.0) * sr as f64) as usize;
      for i in 0..((0.015 * sr as f64) as usize).min(n.saturating_sub(off_start)) {
        let e = (-(i as f64) / (0.004 * sr as f64)).exp();
        samples[off_start + i] += (e * (2.0 * std::f64::consts::PI * 1600.0 * i as f64 / sr as f64).sin() * 0.85) as f32;
      }
    }
    let a = analyze_samples("offbeat_test.flac", &samples, sr, 1, 1);
    assert!(
      a.first_beat_ms < 40.0,
      "expected phase lock on sub-kick at ~0 ms, got {} ms",
      a.first_beat_ms
    );
  }

  #[test]
  fn computes_features_and_distinguishes_groove() {
    let sr = 22050;
    let make_house = |bpm: f64| -> Vec<f32> {
      let beat_ms = 60_000.0 / bpm;
      let seconds = 20.0;
      let n = (seconds * sr as f64) as usize;
      let mut s = vec![0.0f32; n];
      let total = ((seconds * 1000.0) / beat_ms) as usize;
      for b in 0..total {
        let start = ((b as f64 * beat_ms) / 1000.0 * sr as f64) as usize;
        for i in 0..((0.08 * sr as f64) as usize).min(n.saturating_sub(start)) {
          let e = (-(i as f64) / (0.025 * sr as f64)).exp();
          s[start + i] += (e * (2.0 * std::f64::consts::PI * 60.0 * i as f64 / sr as f64).sin() * 0.85) as f32;
        }
      }
      s
    };
    let make_dnb = || -> Vec<f32> {
      let beat_ms = 60_000.0 / 174.0;
      let seconds = 20.0;
      let n = (seconds * sr as f64) as usize;
      let mut s = vec![0.0f32; n];
      let total = ((seconds * 1000.0) / beat_ms) as usize;
      for b in 0..total {
        let in_bar = b % 4;
        let t_ms = b as f64 * beat_ms;
        if in_bar == 0 || in_bar == 2 {
          let offset = if in_bar == 2 { 0.5 * beat_ms } else { 0.0 };
          let start = (((t_ms + offset) / 1000.0) * sr as f64) as usize;
          for i in 0..((0.07 * sr as f64) as usize).min(n.saturating_sub(start)) {
            let e = (-(i as f64) / (0.02 * sr as f64)).exp();
            s[start + i] += (e * (2.0 * std::f64::consts::PI * 60.0 * i as f64 / sr as f64).sin() * 0.85) as f32;
          }
        }
        if in_bar == 1 || in_bar == 3 {
          let start = ((t_ms / 1000.0) * sr as f64) as usize;
          for i in 0..((0.04 * sr as f64) as usize).min(n.saturating_sub(start)) {
            let e = (-(i as f64) / (0.012 * sr as f64)).exp();
            s[start + i] += (e * (2.0 * std::f64::consts::PI * 1800.0 * i as f64 / sr as f64).sin() * 0.7) as f32;
          }
        }
      }
      s
    };

    let h1 = analyze_samples("h1.flac", &make_house(124.0), sr, 1, 1);
    let h2 = analyze_samples("h2.flac", &make_house(128.0), sr, 1, 1);
    let d1 = analyze_samples("d1.flac", &make_dnb(), sr, 1, 1);

    let f1 = h1.features.expect("features missing");
    let f2 = h2.features.expect("features missing");
    let fd = d1.features.expect("features missing");

    assert_eq!(f1.energy_curve.len(), 32);
    assert_eq!(f1.groove_fingerprint.len(), 32);
    assert!(f1.lufs_integrated > -60.0 && f1.lufs_integrated <= 0.0);

    let cos = |a: &[f32], b: &[f32]| -> f32 {
      a.iter().zip(b.iter()).map(|(x, y)| x * y).sum()
    };
    let sim_house = cos(&f1.groove_fingerprint, &f2.groove_fingerprint);
    let sim_cross = cos(&f1.groove_fingerprint, &fd.groove_fingerprint);
    assert!(
      sim_house > sim_cross,
      "expected house-house ({sim_house}) > house-dnb ({sim_cross})"
    );
  }

  #[test]
  fn high_bpm_profile_locks_dnb_174_with_heavy_offbeat_reese_sub() {
    let sr = 22050;
    let bpm = 174.0;
    let beat_ms = 60_000.0 / bpm;
    let bar_ms = 4.0 * beat_ms;
    let start_ms = 230.0 + 1.0 * beat_ms; // начало первого такта не в 0 мс и со смещением
    let seconds = 32.0;
    let n = (seconds * sr as f64) as usize;
    let mut samples = vec![0.0f32; n];

    let add_tone = |buf: &mut [f32], t_ms: f64, freq: f64, dur_s: f64, decay_s: f64, amp: f64| {
      let start = ((t_ms / 1000.0) * sr as f64) as usize;
      let len = ((dur_s * sr as f64) as usize).min(buf.len().saturating_sub(start));
      for i in 0..len {
        let e = (-(i as f64) / (decay_s * sr as f64)).exp();
        buf[start + i] += (e * (2.0 * std::f64::consts::PI * freq * i as f64 / sr as f64).sin() * amp) as f32;
      }
    };

    let total_beats = ((seconds * 1000.0 - start_ms) / beat_ms) as usize;
    for b in 0..total_beats {
      let t = start_ms + b as f64 * beat_ms;
      let bar = b / 4;
      let in_bar = b % 4;
      if bar < 8 {
        // 8-тактовое эмбиент-интро без ударных (пэд)
        add_tone(&mut samples, t, 220.0, 0.35, 0.25, 0.14);
        continue;
      }
      // Классический 2-step DnB: кик-панч (95 Гц) на 1 и 3.5
      if in_bar == 0 {
        add_tone(&mut samples, t, 95.0, 0.09, 0.028, 0.85);
      }
      if in_bar == 2 {
        add_tone(&mut samples, t + 0.5 * beat_ms, 95.0, 0.08, 0.025, 0.80);
      }
      // Снэйр: тело (220 Гц) + щелчок (2800 Гц) на 2 и 4
      if in_bar == 1 || in_bar == 3 {
        add_tone(&mut samples, t, 220.0, 0.06, 0.020, 0.65);
        add_tone(&mut samples, t, 2800.0, 0.03, 0.009, 0.55);
      }
      // Громкий тянущийся оффбит-саб (48 Гц) на 1.75 и 2.75
      if in_bar == 0 || in_bar == 1 {
        add_tone(&mut samples, t + 0.75 * beat_ms, 48.0, 0.22, 0.14, 0.95);
      }
    }

    let a = analyze_samples_with_options(
      "reese_dnb174.flac",
      &samples,
      sr,
      1,
      1,
      None,
      Some(155.0),
      Some(195.0),
      Some("high_bpm"),
    );
    assert!((a.bpm - bpm).abs() <= 0.05, "expected ~174.0 BPM, got {}", a.bpm);

    let expected_mod = start_ms.rem_euclid(bar_ms);
    let actual_mod = a.first_beat_ms.rem_euclid(bar_ms);
    let diff = (actual_mod - expected_mod)
      .abs()
      .min((actual_mod - expected_mod + bar_ms).abs())
      .min((actual_mod - expected_mod - bar_ms).abs());
    assert!(
      diff < 15.0,
      "DnB bar-1 phase mismatch: got {}, expected {} (diff {:.2} ms, bpm {})",
      a.first_beat_ms,
      start_ms,
      diff,
      a.bpm
    );
  }

  #[test]
  fn high_bpm_profile_locks_straight_172_5_neuro() {
    let sr = 22050;
    let bpm = 172.5;
    let beat_ms = 60_000.0 / bpm;
    let bar_ms = 4.0 * beat_ms;
    let start_ms = 140.0 + 2.0 * beat_ms; // старт с 3-й доли
    let seconds = 32.0;
    let n = (seconds * sr as f64) as usize;
    let mut samples = vec![0.0f32; n];

    let add_tone = |buf: &mut [f32], t_ms: f64, freq: f64, dur_s: f64, decay_s: f64, amp: f64| {
      let start = ((t_ms / 1000.0) * sr as f64) as usize;
      let len = ((dur_s * sr as f64) as usize).min(buf.len().saturating_sub(start));
      for i in 0..len {
        let e = (-(i as f64) / (decay_s * sr as f64)).exp();
        buf[start + i] += (e * (2.0 * std::f64::consts::PI * freq * i as f64 / sr as f64).sin() * amp) as f32;
      }
    };

    let total_beats = ((seconds * 1000.0 - start_ms) / beat_ms) as usize;
    for b in 0..total_beats {
      let t = start_ms + b as f64 * beat_ms;
      let bar = b / 4;
      let in_bar = b % 4;
      let gain = if bar < 4 { 0.25 } else { 1.0 }; // 4 такта тихого интро перед дропом
      if in_bar == 0 || in_bar == 2 {
        add_tone(&mut samples, t, 95.0, 0.085, 0.026, 0.85 * gain);
      }
      if in_bar == 1 || in_bar == 3 {
        add_tone(&mut samples, t, 220.0, 0.06, 0.020, 0.65 * gain);
        add_tone(&mut samples, t, 2800.0, 0.03, 0.009, 0.55 * gain);
      }
      if bar >= 4 && (in_bar == 0 || in_bar == 2) {
        add_tone(&mut samples, t + 0.75 * beat_ms, 50.0, 0.20, 0.12, 0.70);
      }
    }

    let a = analyze_samples_with_options(
      "neuro172_5.flac",
      &samples,
      sr,
      1,
      1,
      None,
      Some(155.0),
      Some(195.0),
      Some("high_bpm"),
    );
    assert!((a.bpm - bpm).abs() <= 0.1, "expected ~172.5 BPM, got {}", a.bpm);

    let expected_mod = start_ms.rem_euclid(bar_ms);
    let actual_mod = a.first_beat_ms.rem_euclid(bar_ms);
    let diff = (actual_mod - expected_mod)
      .abs()
      .min((actual_mod - expected_mod + bar_ms).abs())
      .min((actual_mod - expected_mod - bar_ms).abs());
    assert!(
      diff < 15.0,
      "Neuro bar-1 phase mismatch: got {}, expected {} (diff {:.2} ms, bpm {})",
      a.first_beat_ms,
      start_ms,
      diff,
      a.bpm
    );
  }

  #[test]
  fn detects_intro_drop_breakdown_outro_structure() {
    let sr = 22050u32;
    let frame_rate = 100.0;
    let bpm = 120.0; // 1 bar = 2.0 s = 200 frames
    let total_bars = 56usize;
    let frames_per_bar = 200usize;
    let total_frames = total_bars * frames_per_bar;
    let total_samples = total_bars * 2 * sr as usize;
    let mut samples = vec![0.0f32; total_samples];
    let mut sub_env = vec![0.0f64; total_frames];
    let mut mid_env = vec![0.0f64; total_frames];
    let mut high_env = vec![0.0f64; total_frames];
    let mut full_env = vec![0.0f64; total_frames];

    for bar in 0..total_bars {
      // 0..8: intro
      // 8..24: instrumental drop (strong sub + noise percussion)
      // 24..32: breakdown (low sub)
      // 32..48: vocal chorus (strong tonal 700Hz + 1400Hz harmonic formants with 4Hz syllabic modulation + kick)
      // 48..56: DJ club outro (kick still going at 0.85, but mids/vocals stripped to 0.25!)
      let (s, m, h, is_vocal) = match bar {
        0..=7 => (0.15, 0.25, 0.35, false),
        8..=23 => (1.00, 0.85, 0.90, false),
        24..=31 => (0.12, 0.78, 0.55, false),
        32..=47 => (0.85, 0.96, 0.70, true),
        _ => (0.85, 0.25, 0.35, false),
      };
      for f in (bar * frames_per_bar)..((bar + 1) * frames_per_bar) {
        sub_env[f] = s;
        mid_env[f] = m;
        high_env[f] = h;
        full_env[f] = (s + m + h) / 3.0;
      }
      let s0 = bar * 2 * sr as usize;
      let s1 = (bar + 1) * 2 * sr as usize;
      for i in s0..s1 {
        let t = i as f32 / sr as f32;
        let kick = (2.0 * std::f32::consts::PI * 65.0 * t).sin() * (s as f32) * 0.5;
        let vocal = if is_vocal {
          let syll = 0.5 + 0.5 * (2.0 * std::f32::consts::PI * 4.5 * t).sin();
          // Естественное вокальное вибрато (~5.2 Гц, ±35 центов = ±2% частоты) + 2 форманты
          let vib_phase = (2.0 * std::f32::consts::PI * 5.2 * t).sin();
          let p1 = 2.0 * std::f32::consts::PI * 720.0 * t + (720.0 * 0.021 / 5.2) * vib_phase;
          let p2 = 2.0 * std::f32::consts::PI * 1440.0 * t + (1440.0 * 0.021 / 5.2) * vib_phase;
          let formants = p1.sin() * 0.6 + p2.sin() * 0.4;
          formants * syll * 0.7
        } else {
          0.0
        };
        samples[i] = kick + vocal;
      }
    }

    let sections = crate::club_structure::detect_club_sections_dsp(
      &samples,
      sr,
      &sub_env,
      &mid_env,
      &high_env,
      &full_env,
      frame_rate,
      bpm,
      0.0,
      total_bars as f64 * 2000.0,
    );
    let kinds: Vec<&str> = sections.iter().map(|s| s.kind.as_str()).collect();
    assert!(kinds.contains(&"intro"), "missing intro in {kinds:?}");
    assert!(kinds.contains(&"drop"), "missing drop in {kinds:?}");
    assert!(kinds.contains(&"breakdown"), "missing breakdown in {kinds:?}");
    assert!(
      !kinds.iter().any(|k| matches!(*k, "chorus" | "verse")),
      "club taxonomy must not contain pop labels, got {kinds:?}"
    );
    assert_eq!(
      kinds.last().copied(),
      Some("outro"),
      "expected trailing DJ outro even with continuing kick, got {kinds:?}"
    );
    assert!(
      sections.len() <= 8,
      "expected clean phrase segmentation without over-chopping, got {} sections: {kinds:?}",
      sections.len()
    );
  }

  #[test]
  fn monotonous_synth_track_has_intro_outro_no_false_chorus_or_stray_buildup() {
    let sr = 22050u32;
    let frame_rate = 100.0;
    let bpm = 120.0; // 1 bar = 2.0 s
    let total_bars = 104usize;
    let frames_per_bar = 200usize;
    let total_frames = total_bars * frames_per_bar;
    let total_samples = total_bars * 2 * sr as usize;
    let mut samples = vec![0.0f32; total_samples];
    let mut sub_env = vec![0.0f64; total_frames];
    let mut mid_env = vec![0.0f64; total_frames];
    let mut high_env = vec![0.0f64; total_frames];
    let mut full_env = vec![0.0f64; total_frames];

    for bar in 0..total_bars {
      // Монотонный техно-трек: бочка 0.95 почти с первого до последнего такта,
      // в середине играет сайдчейн-синт-аккорд (440/554/659/1318 Гц, без вокального вибрато)
      // и короткая 8-тактовая яма между двумя дропами (bar 56..64).
      let (s, m, h, has_synth) = match bar {
        0..=15 => (0.95, 0.72, 0.25, false),
        16..=55 => (0.98, 0.95, 0.88, true),
        56..=63 => (0.12, 0.70, 0.82, true),
        64..=99 => (0.98, 0.96, 0.90, true),
        _ => (0.10, 0.12, 0.10, false), // лишь 4 такта финального фейда
      };
      for f in (bar * frames_per_bar)..((bar + 1) * frames_per_bar) {
        sub_env[f] = s;
        mid_env[f] = m;
        high_env[f] = h;
        full_env[f] = 0.50 * s + 0.30 * m + 0.20 * h;
      }
      let s0 = bar * 2 * sr as usize;
      let s1 = (bar + 1) * 2 * sr as usize;
      for i in s0..s1 {
        let t = i as f32 / sr as f32;
        let kick = (2.0 * std::f32::consts::PI * 62.0 * t).sin() * (s as f32) * 0.5;
        let synth = if has_synth {
          // 4/4 сайдчейн на 2.0 Гц + фиксированные MIDI-ноты без вибрато
          let sc = 0.35 + 0.65 * (0.5 - 0.5 * (2.0 * std::f32::consts::PI * 2.0 * t).cos());
          let chord = (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.4
            + (2.0 * std::f32::consts::PI * 554.37 * t).sin() * 0.3
            + (2.0 * std::f32::consts::PI * 1318.5 * t).sin() * 0.3;
          chord * sc * 0.6
        } else {
          0.0
        };
        samples[i] = kick + synth;
      }
    }

    let sections = crate::club_structure::detect_club_sections_dsp(
      &samples,
      sr,
      &sub_env,
      &mid_env,
      &high_env,
      &full_env,
      frame_rate,
      bpm,
      0.0,
      total_bars as f64 * 2000.0,
    );
    let kinds: Vec<&str> = sections.iter().map(|s| s.kind.as_str()).collect();
    assert_eq!(sections.first().map(|s| s.kind.as_str()), Some("intro"), "expected intro in {kinds:?}");
    assert!(sections[0].bars >= 16, "expected >=16b intro on full track, got {}b", sections[0].bars);
    assert_eq!(sections.last().map(|s| s.kind.as_str()), Some("outro"), "expected outro in {kinds:?}");
    assert!(
      sections.last().unwrap().bars >= 12,
      "expected >=12b outro even on monotonous track, got {}b",
      sections.last().unwrap().bars
    );
    assert!(
      !kinds.iter().any(|k| matches!(*k, "chorus" | "verse")),
      "club taxonomy must not contain pop labels, got {kinds:?}"
    );
    assert!(
      !kinds.contains(&"buildup"),
      "isolated 8-bar dip between two drops must remain breakdown, not stray buildup: {kinds:?}"
    );
    assert!(kinds.contains(&"breakdown"), "expected breakdown at bar 56..64 in {kinds:?}");
  }

  #[test]
  fn clean_detected_bpm_strips_hundredths() {
    assert_eq!(clean_detected_bpm(172.01), 172.0);
    assert_eq!(clean_detected_bpm(127.96), 128.0);
    assert_eq!(clean_detected_bpm(124.52), 124.5);
    assert_eq!(clean_detected_bpm(108.4), 108.4);
    assert_eq!(clean_detected_bpm(97.33), 97.3);
  }
}
