//! Анализ трека для редактора сетки/cue: BPM, первый бит, трёхполосная волна.
//! Результат хранится в `<app_data_dir>/track_analysis/<sha256(path)>.json`.
//! Аудио декодируется ffmpeg в mono 22.05 kHz; в файл тегов ничего не пишется.

use crate::ffmpeg::{apply_no_window, resolve_binary};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Emitter, Manager};

pub const ANALYSIS_VERSION: u32 = 2;
const ANALYSIS_SAMPLE_RATE: u32 = 22050;
const BINS_PER_SECOND: u32 = 150;
const MAX_DURATION_SECS: f64 = 1800.0;
const HOT_CUE_SLOTS: usize = 8;
static ANALYSIS_LOCK: Mutex<()> = Mutex::new(());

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
  hasher.update(path.to_lowercase().as_bytes());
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
    || a.path.to_lowercase() != path.to_lowercase()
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
fn decode_mono(ffmpeg_bin: &Path, path: &Path) -> Result<Vec<f32>, String> {
  let mut cmd = Command::new(ffmpeg_bin);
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

/// Оценка темпа и фазы по onset-огибающей энергии.
/// Грубая оценка по автокорреляции уточняется перебором BPM по контрасту
/// фазовой гистограммы (обычно даёт ровный темп вроде 125.00 вместо 125.29),
/// фаза берётся из максимума той же гистограммы.
/// `bpm_hint` — необязательный BPM из анализа таблицы: если он согласуется
/// с аудио, сетка редактора привязывается к нему.
fn detect_tempo_and_phase(samples: &[f32], sr: u32, bpm_hint: Option<f64>) -> (f64, f64) {
  let sr_f = f64::from(sr.max(1));
  let hop = 128usize;
  let frames = samples.len() / hop;
  if frames < 64 {
    return (120.0, 0.0);
  }
  let mut env = Vec::with_capacity(frames);
  for f in 0..frames {
    let mut sum = 0.0f64;
    for &s in &samples[f * hop..(f + 1) * hop] {
      sum += f64::from(s) * f64::from(s);
    }
    env.push((sum / hop as f64).sqrt());
  }
  // Логарифмическое сжатие + положительная разность.
  let mut onset = vec![0.0f64; frames];
  let mut prev = (1.0 + env[0] * 40.0).ln();
  for f in 1..frames {
    let cur = (1.0 + env[f] * 40.0).ln();
    onset[f] = (cur - prev).max(0.0);
    prev = cur;
  }
  // Сглаживание 3-м окном.
  let mut smooth = vec![0.0f64; frames];
  for f in 1..frames - 1 {
    smooth[f] = 0.25 * onset[f - 1] + 0.5 * onset[f] + 0.25 * onset[f + 1];
  }
  let frame_rate = sr_f / hop as f64;
  let min_lag = ((frame_rate * 60.0 / 200.0).floor() as usize).max(2);
  let max_lag = ((frame_rate * 60.0 / 60.0).ceil() as usize).min(frames / 2);
  if max_lag <= min_lag {
    return (120.0, 0.0);
  }
  let mut lag_score = vec![0.0f64; max_lag + 1];
  let mean: f64 = smooth.iter().sum::<f64>() / frames.max(1) as f64;
  for lag in min_lag..=max_lag {
    let mut acc = 0.0f64;
    let mut cnt = 0usize;
    for f in 0..frames - lag {
      acc += (smooth[f] - mean) * (smooth[f + lag] - mean);
      cnt += 1;
    }
    let corr = if cnt > 0 { acc / cnt as f64 } else { 0.0 };
    let bpm = 60.0 * frame_rate / lag as f64;
    let prior = (-0.5 * ((bpm / 120.0).log2() / 0.8).powi(2)).exp();
    lag_score[lag] = corr.max(0.0) * prior;
  }
  let mut best_lag = min_lag;
  for lag in min_lag..=max_lag {
    if lag_score[lag] > lag_score[best_lag] {
      best_lag = lag;
    }
  }
  // Параболическая интерполяция вершины.
  let mut lag_f = best_lag as f64;
  if best_lag > min_lag && best_lag < max_lag {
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
  while bpm > 190.0 {
    bpm /= 2.0;
  }
  // Грубая автокорреляция даёт темп с точностью ~±0.5%; уточняем его по
  // контрасту фазовой гистограммы сетки: ровные биты (125.00) имеют резко
  // выраженный профиль, а «дробный» промах (125.29) — размытый.
  let (coarse_bpm, _) = refine_bpm(&smooth, frame_rate, bpm, 2.0, 0.02, 64);
  let (mid_bpm, _) = refine_bpm(&smooth, frame_rate, coarse_bpm, 0.05, 0.002, 96);
  let (fine_bpm, _) = refine_bpm(&smooth, frame_rate, mid_bpm, 0.004, 0.0002, 192);
  bpm = fine_bpm;

  // Если есть BPM из анализа таблицы и он попадает в тот же темп (в т.ч. с
  // учётом полу/двойного темпа), берём его как эталон и лишь уточняем фазу.
  if let Some(hint) = bpm_hint.filter(|v| v.is_finite() && *v > 0.0) {
    let mut h = hint;
    while h < 70.0 {
      h *= 2.0;
    }
    while h > 190.0 {
      h /= 2.0;
    }
    let (hint_score, hint_phase) = fold_beat_profile(&smooth, frame_rate, h, 192);
    let (auto_score, _) = fold_beat_profile(&smooth, frame_rate, bpm, 192);
    // Подсказка принимается, если её сетка по контрасту не хуже автооценки
    // (допуск 15% на случай длинных треков с редкими сбоями) и BPM близок.
    if (h - bpm).abs() / bpm.max(1.0) < 0.01 && hint_score >= 0.85 * auto_score {
      bpm = h;
      let first_beat_ms = hint_phase % (60_000.0 / h);
      return (bpm, first_beat_ms);
    }
  }

  let (_, first_beat_ms) = fold_beat_profile(&smooth, frame_rate, bpm, 192);
  (bpm, first_beat_ms % (60_000.0 / bpm))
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
  let (bpm, first_beat_ms) = detect_tempo_and_phase(samples, sr, bpm_hint);
  let waveform_bins = compute_waveform(samples, sr);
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
) -> Result<TrackAnalysis, String> {
  let dir = analysis_dir(&app)?;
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
  let input = PathBuf::from(&path);
  if !input.is_file() {
    return Err(format!("Файл не найден: {path}"));
  }
  let ffmpeg_bin = resolve_binary(&app, "ffmpeg")?;
  let handle = app.clone();
  let res = tauri::async_runtime::spawn_blocking(move || -> Result<TrackAnalysis, String> {
    let _guard = ANALYSIS_LOCK.lock().map_err(|_| "Блокировка анализа повреждена".to_string())?;
    let _ = handle.emit("analysis://track-progress", AnalysisProgressEvent { path: path.clone(), stage: "decode".into() });
    let samples = decode_mono(&ffmpeg_bin, &input)?;
    let (size, modified) = file_signature(&input)?;
    let sr = ANALYSIS_SAMPLE_RATE;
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
  let analysis = sanitize(analysis)?;
  let (size, modified) = file_signature(Path::new(&analysis.path))?;
  if size != analysis.file_size || modified != analysis.modified_ms {
    return Err("Файл изменился после анализа. Пересчитайте анализ трека.".into());
  }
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
}
