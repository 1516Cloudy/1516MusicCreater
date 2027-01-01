//! The native audio stream lives on one short-lived thread. Only the explicit
//! start command can request microphone access. No recording is written to disk.
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;
use tauri::{async_runtime, ipc::Response};

const LIMIT: Duration = Duration::from_secs(60);
const OUTPUT_RATE: usize = 24_000;
const FAILED: &str = "录音中断，请检查麦克风设备和系统权限后重试。";
const CANCELLED: &str = "已取消录音。";

struct Session {
    level: Arc<AtomicU32>,
    end: mpsc::SyncSender<End>,
    result: async_runtime::Receiver<Result<Vec<u8>, String>>,
}

enum End {
    Save,
    Cancel,
    DeviceError,
}

// Single-window app. A session remains available after the 60-second hardware
// timeout so a throttled webview timer can still retrieve the finished take.
static ACTIVE: Mutex<Option<Session>> = Mutex::new(None);

#[tauri::command]
pub async fn record_start() -> Result<(), String> {
    let level = Arc::new(AtomicU32::new(0));
    let worker_level = level.clone();
    let (end, commands) = mpsc::sync_channel(1);
    let (started, mut ready) = async_runtime::channel(1);
    let (done, result) = async_runtime::channel(1);
    {
        let mut slot = ACTIVE.lock().map_err(|_| FAILED)?;
        if slot.is_some() {
            return Err("请先结束当前录音。".into());
        }
        let errors = end.clone();
        std::thread::Builder::new()
            .name("microphone".into())
            .spawn(move || {
                let take = capture(&commands, errors, &started, &worker_level);
                worker_level.store(0, Ordering::Relaxed);
                // Only startup failures need to reach record_start. Later errors
                // are delivered with the recording result from record_stop.
                if let Err(message) = &take {
                    let _ = started.try_send(Err(message.clone()));
                }
                let _ = done.try_send(take);
            })
            .map_err(|_| FAILED)?;
        *slot = Some(Session {
            level: level.clone(),
            end,
            result,
        });
    }
    let response = ready.recv().await.unwrap_or_else(|| Err(FAILED.into()));
    if response.is_err() {
        let mut slot = ACTIVE.lock().map_err(|_| FAILED)?;
        // A cancelled permission prompt may resolve after a new take starts.
        if slot.as_ref().is_some_and(|s| Arc::ptr_eq(&s.level, &level)) {
            *slot = None;
        }
    }
    response
}

#[tauri::command]
pub fn record_level() -> f32 {
    ACTIVE
        .lock()
        .ok()
        .and_then(|slot| {
            slot.as_ref()
                .map(|s| f32::from_bits(s.level.swap(0, Ordering::Relaxed)))
        })
        .unwrap_or_default()
}

#[tauri::command]
pub fn record_cancel() {
    if let Ok(mut slot) = ACTIVE.lock() {
        if let Some(session) = slot.take() {
            let _ = session.end.try_send(End::Cancel);
        }
    }
}

#[tauri::command]
pub async fn record_stop() -> Result<Response, String> {
    let mut session = ACTIVE
        .lock()
        .map_err(|_| FAILED)?
        .take()
        .ok_or("当前没有录音。")?;
    let _ = session.end.try_send(End::Save);
    session
        .result
        .recv()
        .await
        .ok_or(FAILED)?
        .map(Response::new)
}

fn check_active(commands: &mpsc::Receiver<End>) -> Result<(), String> {
    match commands.try_recv() {
        Err(mpsc::TryRecvError::Empty) => Ok(()),
        Ok(End::DeviceError) => Err(FAILED.into()),
        _ => Err(CANCELLED.into()),
    }
}

#[cfg(target_os = "macos")]
fn request_access(commands: &mpsc::Receiver<End>) -> Result<(), String> {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_av_foundation::{AVAuthorizationStatus as Status, AVCaptureDevice, AVMediaTypeAudio};
    use objc2_foundation::{NSBundle, ns_string};
    const DENIED: &str = "请在系统设置的「隐私与安全性 → 麦克风」中允许 1516音乐助手录音。";

    // macOS terminates the process if an unpackaged executable requests
    // access without a purpose string. Tauri embeds it in dev and .app builds.
    if NSBundle::mainBundle()
        .objectForInfoDictionaryKey(ns_string!("NSMicrophoneUsageDescription"))
        .is_none()
    {
        return Err("请从 1516音乐助手.app 打开应用后再录音。".into());
    }
    // SAFETY: AVMediaTypeAudio is a supported AVFoundation constant. The
    // completion block owns its Send + Sync channel and touches no UI state.
    unsafe {
        let audio = AVMediaTypeAudio.ok_or(FAILED)?;
        match AVCaptureDevice::authorizationStatusForMediaType(audio) {
            Status::Authorized => return Ok(()),
            Status::NotDetermined => (),
            _ => return Err(DENIED.into()),
        }
        let (reply, permission) = mpsc::channel();
        let handler = RcBlock::new(move |granted: Bool| {
            let _ = reply.send(granted.as_bool());
        });
        AVCaptureDevice::requestAccessForMediaType_completionHandler(audio, &handler);
        for _ in 0..1200 {
            check_active(commands)?;
            match permission.recv_timeout(Duration::from_millis(100)) {
                Ok(true) => return Ok(()),
                Ok(false) => return Err(DENIED.into()),
                Err(mpsc::RecvTimeoutError::Timeout) => (),
                Err(_) => return Err(FAILED.into()),
            }
        }
    }
    Err("麦克风授权超时，请重新点击录音。".into())
}

fn capture(
    commands: &mpsc::Receiver<End>,
    errors: mpsc::SyncSender<End>,
    started: &async_runtime::Sender<Result<(), String>>,
    level: &Arc<AtomicU32>,
) -> Result<Vec<u8>, String> {
    check_active(commands)?;
    #[cfg(target_os = "macos")]
    objc2::rc::autoreleasepool(|_| request_access(commands))?;
    check_active(commands)?;
    let device = cpal::default_host()
        .default_input_device()
        .ok_or("未找到麦克风，请检查系统的默认输入设备。")?;
    let config = device.default_input_config().map_err(|_| FAILED)?;
    let rate = config.sample_rate() as usize;
    let channels = config.channels() as usize;
    if !(8_000..=192_000).contains(&rate) || channels == 0 || config.sample_format().is_dsd() {
        return Err("请将麦克风设为 44.1 或 48 kHz 后重试。".into());
    }
    let max = rate * LIMIT.as_secs() as usize;
    let samples = Arc::new(Mutex::new(Vec::with_capacity(max)));
    let input = samples.clone();
    let meter = level.clone();
    let on_error = move |_| {
        let _ = errors.try_send(End::DeviceError);
    };
    let stream = device
        .build_input_stream_raw(
            &config.config(),
            config.sample_format(),
            move |chunk, _| {
                // Only this callback writes until the stream has stopped. Never
                // allocate on the audio thread or wait on the UI for the meter.
                let Ok(mut out) = input.try_lock() else {
                    return;
                };
                let room = max.saturating_sub(out.len());
                macro_rules! collect {
                    ($ty:ty) => {
                        if let Some(data) = chunk.as_slice::<$ty>() {
                            let peak = append(&mut out, data, channels, room);
                            meter.fetch_max(peak.to_bits(), Ordering::Relaxed);
                        }
                    };
                }
                match chunk.sample_format() {
                    SampleFormat::F32 => collect!(f32),
                    SampleFormat::F64 => collect!(f64),
                    SampleFormat::I8 => collect!(i8),
                    SampleFormat::I16 => collect!(i16),
                    SampleFormat::I24 => collect!(cpal::I24),
                    SampleFormat::I32 => collect!(i32),
                    SampleFormat::I64 => collect!(i64),
                    SampleFormat::U8 => collect!(u8),
                    SampleFormat::U16 => collect!(u16),
                    SampleFormat::U24 => collect!(cpal::U24),
                    SampleFormat::U32 => collect!(u32),
                    SampleFormat::U64 => collect!(u64),
                    _ => (),
                }
            },
            on_error,
            None,
        )
        .map_err(|_| FAILED)?;
    check_active(commands)?;
    stream.play().map_err(|_| FAILED)?;
    started.try_send(Ok(())).map_err(|_| CANCELLED)?;
    let result = wait_for_stop(commands, LIMIT);
    drop(stream);
    result?;
    let raw = std::mem::take(&mut *samples.lock().map_err(|_| FAILED)?);
    if raw.len() < rate / 4 {
        return Err("录音太短或未收到声音，请检查麦克风后重录。".into());
    }
    if !raw.iter().any(|v| v.abs() > 0.0005) {
        return Err("未录到声音，请检查麦克风权限和输入音量。".into());
    }
    Ok(pcm(&raw, rate))
}

fn wait_for_stop(commands: &mpsc::Receiver<End>, limit: Duration) -> Result<(), String> {
    match commands.recv_timeout(limit) {
        Ok(End::Save) | Err(mpsc::RecvTimeoutError::Timeout) => Ok(()),
        Ok(End::DeviceError) => Err(FAILED.into()),
        _ => Err(CANCELLED.into()),
    }
}

fn append<T: SizedSample>(out: &mut Vec<f32>, data: &[T], channels: usize, room: usize) -> f32
where
    f32: FromSample<T>,
{
    let mut peak = 0.0_f32;
    for frame in data.chunks_exact(channels).take(room) {
        let value = frame.iter().map(|v| v.to_sample::<f32>()).sum::<f32>() / channels as f32;
        let value = if value.is_finite() {
            value.clamp(-1.0, 1.0)
        } else {
            0.0
        };
        peak = peak.max(value.abs());
        out.push(value);
    }
    peak
}

// Windowed sinc low-pass, evaluated after capture. Precompute fractional
// delays so ordinary 44.1 kHz microphones keep pitch and sibilants do not alias.
fn pcm(raw: &[f32], rate: usize) -> Vec<u8> {
    use std::f32::consts::PI;
    const PHASES: usize = 128;
    const WIDTH: usize = 48;
    let cutoff = 0.9 * (OUTPUT_RATE as f32 / rate as f32).min(1.0);
    let mut filters = vec![[0.0; WIDTH]; PHASES];
    for (i, row) in filters.iter_mut().enumerate() {
        for (j, coefficient) in row.iter_mut().enumerate() {
            let x = j as f32 - (WIDTH / 2 - 1) as f32 - i as f32 / PHASES as f32;
            let window = 0.5 + 0.5 * (2.0 * PI * x / WIDTH as f32).cos();
            *coefficient = if x == 0.0 {
                cutoff
            } else {
                window * (PI * cutoff * x).sin() / (PI * x)
            };
        }
        let sum = row.iter().sum::<f32>();
        for c in row {
            *c /= sum;
        }
    }
    let frames = raw.len() * OUTPUT_RATE / rate;
    let mut bytes = Vec::with_capacity(frames * 2);
    for i in 0..frames {
        let pos = i * rate;
        let center = pos / OUTPUT_RATE;
        let filter = &filters[(pos % OUTPUT_RATE) * PHASES / OUTPUT_RATE];
        let sample = if rate == OUTPUT_RATE {
            raw[center]
        } else {
            let first = center as isize - (WIDTH / 2 - 1) as isize;
            filter
                .iter()
                .enumerate()
                .map(|(j, c)| {
                    let idx = (first + j as isize) as usize;
                    raw.get(idx).copied().unwrap_or_default() * c
                })
                .sum()
        };
        bytes.extend_from_slice(&((sample * 32_768.0).round() as i16).to_le_bytes());
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;
    use tauri::ipc::{InvokeResponseBody, IpcResponse};

    #[test]
    fn downmix_limits_frames_and_keeps_pcm_finite() {
        let mut out = Vec::new();
        let peak = append(&mut out, &[0i16, -32768, 8192, 8192, 0, 0], 2, 2);
        assert_eq!(peak, 0.5);
        assert_eq!(out, [-0.5, 0.25]);
        assert_eq!(append(&mut out, &[f32::NAN, 2., -2.], 1, 3), 1.);
        assert_eq!(out, [-0.5, 0.25, 0., 1., -1.]);
        assert_eq!(
            pcm(&out, OUTPUT_RATE),
            [0, 0xc0, 0, 0x20, 0, 0, 0xff, 0x7f, 0, 0x80]
        );
    }

    fn sine(rate: usize, hz: f32) -> Vec<f32> {
        (0..rate / 4)
            .map(|i| 0.5 * (TAU * hz * (i as f32 / rate as f32)).sin())
            .collect()
    }

    #[test]
    fn resampling_preserves_pitch_and_filters_above_nyquist() {
        for (rate, hz) in [
            (16_000, 330.),
            (44_100, 330.),
            (48_000, 330.),
            (48_000, 18_000.),
        ] {
            let raw = pcm(&sine(rate, hz), rate);
            let reference = sine(OUTPUT_RATE, if hz > 12_000. { 0. } else { hz });
            assert_eq!(raw.len(), reference.len() * 2);
            for i in 64..reference.len() - 64 {
                let v = i16::from_le_bytes([raw[i * 2], raw[i * 2 + 1]]) as f32 / 32_768.;
                assert!((v - reference[i]).abs() < 0.002, "{rate} Hz, frame {i}");
            }
        }
    }

    #[test]
    fn cancellation_timeout_and_disconnection_end_capture() {
        let (tx, rx) = mpsc::sync_channel(1);
        check_active(&rx).unwrap();
        wait_for_stop(&rx, Duration::ZERO).unwrap();
        tx.try_send(End::Save).unwrap();
        wait_for_stop(&rx, Duration::ZERO).unwrap();
        tx.try_send(End::DeviceError).unwrap();
        assert_eq!(wait_for_stop(&rx, Duration::ZERO).unwrap_err(), FAILED);
        tx.try_send(End::Cancel).unwrap();
        assert_eq!(check_active(&rx).unwrap_err(), CANCELLED);
        drop(tx);
        assert_eq!(wait_for_stop(&rx, Duration::ZERO).unwrap_err(), CANCELLED);
    }

    #[test]
    fn meter_cancel_and_late_stop_without_opening_an_audio_device() {
        let fake_session = || {
            let (end, commands) = mpsc::sync_channel(1);
            let (done, result) = async_runtime::channel(1);
            *ACTIVE.lock().unwrap() = Some(Session {
                level: Arc::new(AtomicU32::new(0.75f32.to_bits())),
                end,
                result,
            });
            (commands, done)
        };
        let (commands, _done) = fake_session();
        assert_eq!(record_level(), 0.75);
        assert_eq!(record_level(), 0.);
        record_cancel();
        assert!(matches!(commands.try_recv(), Ok(End::Cancel)));
        assert!(async_runtime::block_on(record_stop()).is_err());
        let (commands, done) = fake_session();
        drop(commands);
        done.try_send(Ok(vec![1, 2, 3, 4])).unwrap();
        let saved = async_runtime::block_on(record_stop()).unwrap();
        assert!(
            matches!(saved.body().unwrap(), InvokeResponseBody::Raw(bytes) if bytes == [1, 2, 3, 4])
        );
        assert_eq!(record_level(), 0.);
    }
}
