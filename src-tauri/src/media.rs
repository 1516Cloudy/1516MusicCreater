use music1516::{Request, music};
use serde::Deserialize;
use tauri::{WebviewWindow, async_runtime::spawn_blocking, ipc::Response};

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
        let bytes = format.bytes(&score, seconds)?;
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
