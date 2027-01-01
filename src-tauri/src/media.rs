use music1516::{Request, music};
use serde::{Deserialize, de::DeserializeOwned};
use tauri::{
    WebviewWindow,
    async_runtime::spawn_blocking,
    ipc::{InvokeBody, Request as IpcRequest, Response},
};

const MAX_JSON: usize = 65_536;
const MAX_PCM: usize = 120 * 24_000 * 2;
const INVALID: &str = "作品数据格式不正确，请重新生成。";

// Request and response share a little-endian JSON length followed by UTF-8
// metadata and one or more binary buffers. Never accept an output path in IPC.
fn unpack<T: DeserializeOwned>(body: &InvokeBody) -> Result<(T, &[u8]), String> {
    let InvokeBody::Raw(data) = body else {
        return Err(INVALID.into());
    };
    let (size, rest) = data.split_first_chunk::<4>().ok_or(INVALID)?;
    let size = u32::from_le_bytes(*size) as usize;
    if !(1..=MAX_JSON).contains(&size) {
        return Err(INVALID.into());
    }
    let (json, payload) = rest.split_at_checked(size).ok_or(INVALID)?;
    Ok((serde_json::from_slice(json).map_err(|_| INVALID)?, payload))
}

fn song_input(body: &InvokeBody) -> Result<(Request, Vec<i16>), String> {
    let (input, pcm) = unpack(body)?;
    if pcm.is_empty() || pcm.len() > MAX_PCM || pcm.len() % 2 != 0 {
        return Err("请提供两分钟内的 24 kHz 单声道人声录音。".into());
    }
    Ok((
        input,
        pcm.chunks_exact(2)
            .map(|b| i16::from_le_bytes([b[0], b[1]]))
            .collect(),
    ))
}

fn preview_song(input: Request, voice: &[i16]) -> Result<Vec<u8>, String> {
    let (score, song) = music1516::render_song(input, voice)?;
    let header = serde_json::json!({
        "score":score, "lines":song.lines, "wav":song.wav.len(), "midi":song.midi.len()
    })
    .to_string();
    let mut packet = Vec::with_capacity(4 + header.len() + song.wav.len() + song.midi.len());
    packet.extend((header.len() as u32).to_le_bytes());
    packet.extend_from_slice(header.as_bytes());
    packet.extend(song.wav);
    packet.extend(song.midi);
    Ok(packet)
}

#[tauri::command]
pub async fn render_song(request: IpcRequest<'_>) -> Result<Response, String> {
    let (input, voice) = song_input(request.body())?;
    spawn_blocking(move || preview_song(input, &voice).map(Response::new))
        .await
        .map_err(|_| "演唱任务中断，请重试。")?
}

// A single binary IPC response avoids turning several MB of PCM into a JSON array.
// Layout: little-endian u32 length of the UTF-8 score, that score, then the WAV.
fn preview(input: Request) -> Result<Vec<u8>, String> {
    let seconds = input.seconds;
    let score = input.prepare()?;
    let json = serde_json::to_vec(&score).map_err(|_| "无法生成乐谱")?;
    let wav = music::wav(&score, seconds);
    let mut packet = Vec::with_capacity(4 + json.len() + wav.len());
    packet.extend((json.len() as u32).to_le_bytes());
    packet.extend(json);
    packet.extend(wav);
    Ok(packet)
}

#[tauri::command]
pub async fn render_music(input: Request) -> Result<Response, String> {
    spawn_blocking(move || preview(input).map(Response::new))
        .await
        .map_err(|_| "编曲任务中断，请重试。")?
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Wav,
    Midi,
    Json,
}

impl Format {
    fn extension(self) -> &'static str {
        match self {
            Self::Wav => "wav",
            Self::Midi => "mid",
            Self::Json => "json",
        }
    }

    fn bytes(self, score: &music::Score, seconds: u32) -> Result<Vec<u8>, String> {
        match self {
            Self::Wav => Ok(music::wav(score, seconds)),
            Self::Midi => Ok(music::midi(score, seconds)),
            Self::Json => serde_json::to_vec_pretty(score).map_err(|_| "无法导出乐谱。".into()),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveSong {
    title: String,
    format: Format,
}

// Validate the encoder's fixed 24 kHz stereo PCM16 layout, including both
// length fields. A valid clip has exactly 15, 30 or 60 seconds of audio.
fn valid_wav(data: &[u8]) -> bool {
    let Some((head, samples)) = data.split_first_chunk::<44>() else {
        return false;
    };
    matches!(samples.len(), 1_440_000 | 2_880_000 | 5_760_000)
        && &head[..4] == b"RIFF"
        && head[4..8] == ((samples.len() + 36) as u32).to_le_bytes()
        && &head[8..24] == b"WAVEfmt \x10\0\0\0\x01\0\x02\0"
        && head[24..28] == 24_000u32.to_le_bytes()
        && head[28..32] == 96_000u32.to_le_bytes()
        && &head[32..40] == b"\x04\0\x10\0data"
        && head[40..44] == (samples.len() as u32).to_le_bytes()
}

fn valid_midi(data: &[u8]) -> bool {
    let Some((head, mut rest)) = data.split_first_chunk::<14>() else {
        return false;
    };
    let tracks = u16::from_be_bytes([head[10], head[11]]);
    if data.len() > 256 * 1024
        || &head[..10] != b"MThd\0\0\0\x06\0\x01"
        || !(2..=6).contains(&tracks)
        || head[12..14] != 240u16.to_be_bytes()
    {
        return false;
    }
    for _ in 0..tracks {
        let Some((size, bytes)) = rest
            .strip_prefix(b"MTrk")
            .and_then(|b| b.split_first_chunk::<4>())
        else {
            return false;
        };
        let Some((track, next)) = bytes.split_at_checked(u32::from_be_bytes(*size) as usize) else {
            return false;
        };
        if track.len() < 4 || !track.ends_with(&[0xff, 0x2f, 0]) {
            return false;
        }
        rest = next;
    }
    rest.is_empty()
}

fn valid_score(data: &[u8]) -> Result<(), String> {
    if data.len() > MAX_JSON {
        return Err(INVALID.into());
    }
    let mut doc: serde_json::Value = serde_json::from_slice(data).map_err(|_| INVALID)?;
    let object = doc.as_object_mut().ok_or(INVALID)?;
    let lyrics = object.remove("lyrics").ok_or(INVALID)?;
    let lyrics = lyrics.as_str().ok_or(INVALID)?;
    let lines: Vec<u32> =
        serde_json::from_value(object.remove("lines").ok_or(INVALID)?).map_err(|_| INVALID)?;
    if lyrics.len() > 8192
        || lyrics.chars().any(|c| c.is_control() && !c.is_whitespace())
        || !(1..=240).contains(&lines.len())
        || lyrics
            .lines()
            .filter(|line| !line.trim().is_empty())
            .count()
            != lines.len()
        || lines.windows(2).any(|w| w[0] >= w[1])
        || lines.last().is_some_and(|&t| t >= 60_000)
    {
        return Err(INVALID.into());
    }
    let score: music::Score = serde_json::from_value(doc).map_err(|_| INVALID)?;
    score.validate()
}

fn song_export(body: &InvokeBody) -> Result<(SaveSong, Vec<u8>), String> {
    let (meta, bytes) = unpack::<SaveSong>(body)?;
    match meta.format {
        Format::Wav if valid_wav(bytes) => (),
        Format::Midi if valid_midi(bytes) => (),
        Format::Json => valid_score(bytes)?,
        _ => return Err(INVALID.into()),
    }
    Ok((meta, bytes.to_owned()))
}

fn filename(title: &str, ext: &str) -> String {
    let name: String = title
        .chars()
        .take(64)
        .map(|c| {
            if c.is_control() || r#"/\:*?"<>|"#.contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let name = name.trim_matches([' ', '.']);
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        base.strip_prefix(prefix).is_some_and(|n| {
            matches!(
                n,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    });
    match name {
        "" => format!("我的作品.{ext}"),
        _ if reserved => format!("_{name}.{ext}"),
        _ => format!("{name}.{ext}"),
    }
}

#[tauri::command]
pub async fn save_music(
    window: WebviewWindow,
    title: String,
    input: Request,
    format: Format,
) -> Result<bool, String> {
    let seconds = input.seconds;
    let score = input.prepare()?;
    export(window, title, format, move || format.bytes(&score, seconds)).await
}

#[tauri::command]
pub async fn save_song(window: WebviewWindow, request: IpcRequest<'_>) -> Result<bool, String> {
    let (meta, bytes) = song_export(request.body())?;
    export(window, meta.title, meta.format, move || Ok(bytes)).await
}

async fn export(
    window: WebviewWindow,
    title: String,
    format: Format,
    make_bytes: impl FnOnce() -> Result<Vec<u8>, String> + Send + 'static,
) -> Result<bool, String> {
    let ext = format.extension();
    // Never accept a destination path from the webview. The native dialog owns
    // the filename, extension and any overwrite confirmation.
    let file = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("另存作品")
        .add_filter(ext.to_uppercase(), &[ext])
        .set_file_name(filename(&title, ext))
        .save_file()
        .await;
    let Some(file) = file else { return Ok(false) };
    if !file
        .path()
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case(ext))
    {
        return Err(format!("文件名需要以 .{ext} 结尾，请重新选择。"));
    }
    spawn_blocking(move || {
        let bytes = make_bytes()?;
        std::fs::write(file.path(), bytes)
            .map_err(|_| "无法写入文件，请检查目录权限和磁盘空间。")?;
        Ok(true)
    })
    .await
    .map_err(|_| "保存任务中断，请重试。")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn packet(meta: serde_json::Value, payload: &[u8]) -> InvokeBody {
        let json = meta.to_string();
        let mut data = (json.len() as u32).to_le_bytes().to_vec();
        data.extend_from_slice(json.as_bytes());
        data.extend_from_slice(payload);
        InvokeBody::Raw(data)
    }

    #[test]
    fn binary_song_preview_and_exports_share_the_same_audio_and_lyrics() {
        let lyrics = "海\n风";
        let request = json!({
            "seconds":15,"prompt":"海","seed":17,
            "vocal":{"lyrics":lyrics,"parts":[12000,12000],"high":false,"gain":1.0}
        });
        let pcm: Vec<_> = (0..24000)
            .flat_map(|i| {
                let phase = std::f32::consts::TAU * 220. * i as f32 / 24000.;
                ((phase.sin() * 9000.) as i16).to_le_bytes()
            })
            .collect();
        let (input, voice) = song_input(&packet(request, &pcm)).unwrap();
        assert_eq!(voice.len(), 24000);
        assert_eq!(voice[1], i16::from_le_bytes([pcm[2], pcm[3]]));
        let response = InvokeBody::Raw(preview_song(input, &voice).unwrap());
        let (meta, payload) = unpack::<serde_json::Value>(&response).unwrap();
        let (wav, midi) = payload.split_at(meta["wav"].as_u64().unwrap() as usize);
        assert_eq!(meta["midi"], midi.len());
        assert_eq!(meta["lines"].as_array().unwrap().len(), 2);
        assert!(meta["lines"][0].as_u64().unwrap() < meta["lines"][1].as_u64().unwrap());
        assert!(midi.windows(3).any(|s| s == "风".as_bytes()));
        let mut score = meta["score"].clone();
        score["lyrics"] = json!(lyrics);
        score["lines"] = meta["lines"].clone();
        let json = serde_json::to_vec_pretty(&score).unwrap();
        for (format, content) in [("wav", wav), ("midi", midi), ("json", &json[..])] {
            let header = json!({"format":format, "title":"海风"});
            let (meta, bytes) = song_export(&packet(header.clone(), content)).unwrap();
            assert_eq!(meta.title, "海风");
            assert_eq!(bytes, content);
            assert!(song_export(&packet(header, &content[..content.len() - 1])).is_err());
        }
        score["lines"] = json!([20, 10]);
        assert!(valid_score(&serde_json::to_vec(&score).unwrap()).is_err());
        score["lines"] = meta["lines"].clone();
        score["path"] = json!("/tmp/elsewhere");
        assert!(valid_score(&serde_json::to_vec(&score).unwrap()).is_err());
    }

    #[test]
    fn rejects_malformed_raw_packets_and_untrusted_destinations() {
        let req = json!({"seconds":15});
        for body in [
            InvokeBody::Json(req.clone()),
            InvokeBody::Raw(vec![0, 1, 2]),
            InvokeBody::Raw(vec![0xff; 4]),
            InvokeBody::Raw(vec![3, 0, 0, 0, 1]),
            packet(req.clone(), &[]),
            packet(req.clone(), &[1]),
            packet(req, &vec![0; MAX_PCM + 2]),
        ] {
            assert!(song_input(&body).is_err());
        }
        for header in [
            json!({"title":"海", "format":"txt"}),
            json!({"title":"海", "format":"wav", "path":"C:\\other.wav"}),
        ] {
            assert!(unpack::<SaveSong>(&packet(header, b"RIFF")).is_err());
        }
        assert!(!valid_midi(
            b"MThd\0\0\0\x06\0\x01\0\x02\0\xf0MTrk\xff\xff\xff\xff"
        ));
    }

    #[test]
    fn same_score_drives_preview_and_all_three_exports() {
        let request =
            serde_json::from_value(json!({"seconds":15,"prompt":"夜雨，吉他","seed":17})).unwrap();
        let packet = preview(request).unwrap();
        let end = 4 + u32::from_le_bytes(packet[..4].try_into().unwrap()) as usize;
        let score: music::Score = serde_json::from_slice(&packet[4..end]).unwrap();
        score.validate().unwrap();
        assert_eq!(score.instrument, "吉他");
        assert_eq!(packet.len() - end, 44 + 15 * 96000);
        assert_eq!(packet[end..], Format::Wav.bytes(&score, 15).unwrap());
        assert!(Format::Midi.bytes(&score, 15).unwrap().starts_with(b"MThd"));
        let json: serde_json::Value =
            serde_json::from_slice(&Format::Json.bytes(&score, 15).unwrap()).unwrap();
        assert_eq!(json, serde_json::to_value(score).unwrap());
    }

    #[test]
    fn invalid_durations_and_filenames() {
        let request = serde_json::from_value(json!({"seconds":999,"prompt":"海"})).unwrap();
        assert!(preview(request).is_err());
        assert_eq!(filename("..", "wav"), "我的作品.wav");
        assert_eq!(filename("../海:风\\雨", "mid"), "_海_风_雨.mid");
        assert_eq!(filename("cOm1.txt", "json"), "_cOm1.txt.json");
    }
}
