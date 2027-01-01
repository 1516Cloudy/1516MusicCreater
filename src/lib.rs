//! The model supplies a bounded, declarative score. No provider output is executed.
pub mod music;
use music::Score;
use serde::Deserialize;
use serde_json::json;
use std::cell::RefCell;

const LIMIT: usize = 65536;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub seconds: u32,
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    style: String,
    #[serde(default)]
    seed: u32,
    #[serde(default)]
    score: Option<Score>,
    #[serde(default)]
    bpm: Option<u32>,
    #[serde(default)]
    instrument: Option<String>,
    #[serde(default)]
    drums: Option<bool>,
    #[serde(default)]
    minor: Option<bool>,
    #[serde(default)]
    vocal: Option<VocalSettings>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VocalSettings {
    lyrics: String,
    parts: Vec<usize>,
    high: bool,
    gain: f32,
}

pub fn render_song(mut input: Request, voice: &[i16]) -> Result<(Score, music::Song), String> {
    let settings = input.vocal.take().ok_or("请填写歌词和人声设置")?;
    let seconds = input.seconds;
    let score = input.prepare()?;
    let song = music::song(
        &score,
        seconds,
        &settings.lyrics,
        voice,
        &settings.parts,
        settings.high,
        settings.gain,
    )?;
    Ok((score, song))
}

impl Request {
    pub fn prepare(self) -> Result<Score, String> {
        if self.vocal.is_some() {
            return Err("人声作品需要提供录音".into());
        }
        if !matches!(self.seconds, 15 | 30 | 60) {
            return Err("请选择 15、30 或 60 秒".into());
        }
        let mut score = match self.score {
            Some(score) => score,
            None => {
                let prompt = self.prompt.trim();
                if prompt.is_empty() || prompt.chars().count() > 500 {
                    return Err("请用 1 至 500 字描述你想听的音乐".into());
                }
                music::compose(prompt, &self.style, self.seconds, self.seed)
            }
        };
        if let Some(value) = self.bpm {
            score.bpm = value;
        }
        if let Some(value) = self.instrument {
            score.instrument = value;
        }
        if let Some(value) = self.drums {
            score.drums = value;
        }
        if let Some(value) = self.minor {
            score.minor = value;
        }
        score.validate()?;
        Ok(score)
    }
}

/// Web Worker bridge. The input allocation is owned by Rust across calls. Only the
/// length advertised by the caller is read. Output stays valid until the next render.
#[derive(Default)]
struct Buffers {
    input: Vec<u8>,
    voice: Vec<i16>,
    header: Vec<u8>,
    wav: Vec<u8>,
    midi: Vec<u8>,
}

impl Buffers {
    fn render(&mut self) -> Result<(), String> {
        let request: Request = serde_json::from_slice(&self.input)
            .map_err(|_| "无法读取乐谱。请检查 JSON 中的字段、数字和布尔值。")?;
        let seconds = request.seconds;
        let (score, lines) = if request.vocal.is_some() {
            let (score, song) = render_song(request, &self.voice)?;
            self.wav = song.wav;
            self.midi = song.midi;
            (score, song.lines)
        } else {
            let score = request.prepare()?;
            self.wav = music::wav(&score, seconds);
            self.midi = music::midi(&score, seconds);
            (score, vec![])
        };
        self.header =
            json!({"score": score,"lines":lines, "wav": self.wav.len(), "midi": self.midi.len()})
                .to_string()
                .into_bytes();
        Ok(())
    }
}

thread_local! { static DATA: RefCell<Buffers> = RefCell::default(); }

#[unsafe(no_mangle)]
pub extern "C" fn reserve_input(len: usize) -> *mut u8 {
    if len == 0 || len > LIMIT {
        return std::ptr::null_mut();
    }
    DATA.with_borrow_mut(|data| {
        data.input.resize(len, 0);
        data.input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn reserve_voice(samples: usize) -> *mut i16 {
    if samples == 0 || samples > 120 * 24000 {
        return std::ptr::null_mut();
    }
    DATA.with_borrow_mut(|data| {
        data.voice.resize(samples, 0);
        data.voice.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn render() -> usize {
    DATA.with_borrow_mut(|data| {
        data.wav = Vec::new();
        data.midi = Vec::new();
        if let Err(err) = data.render() {
            data.header = json!({"error":err}).to_string().into_bytes();
        }
        data.voice.fill(0);
        data.voice.clear();
        data.header.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output(index: u32) -> *const u8 {
    DATA.with_borrow(|data| match index {
        0 => data.header.as_ptr(),
        1 => data.wav.as_ptr(),
        2 => data.midi.as_ptr(),
        _ => std::ptr::null(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_examples() {
        let scores: Vec<Score> =
            serde_json::from_str(include_str!("../web/examples.json")).unwrap();
        assert_eq!(scores.len(), 3);
        for score in scores {
            score.validate().unwrap();
        }
    }

    #[test]
    fn validate_settings_and_request_limits() {
        let mut data = Buffers::default();
        for input in [
            json!({"seconds": 16}),
            json!({"seconds": 15, "prompt": " "}),
            json!({"seconds": 15, "prompt": "云", "bpm": 200}),
            json!({"seconds": 60,"score": {"chords": []}}),
        ] {
            data.input = input.to_string().into_bytes();
            assert!(data.render().is_err());
            assert!(data.wav.is_empty() && data.midi.is_empty());
        }
        assert!(reserve_input(LIMIT + 1).is_null());
        let request: Request = serde_json::from_value(json!({"seconds":30,"prompt":"海","bpm":117,"instrument":"吉他","minor":true,"drums":false})).unwrap();
        let score = request.prepare().unwrap();
        assert_eq!(
            (
                score.bpm,
                score.instrument.as_str(),
                score.minor,
                score.drums
            ),
            (117, "吉他", true, false)
        );
    }
}
