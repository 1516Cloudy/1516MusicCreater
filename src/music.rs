//! A small, bounded score language shared by the text model and offline composer.
//! The two exporters play the same arrangement, including its closing cadence.

mod arrangement;
mod midi;
mod song;
mod synth;
mod vocal;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};

pub use midi::midi;
pub use song::{Song, song};
pub use synth::wav;

const STYLES: [&str; 6] = ["流行", "民谣", "电子", "爵士", "轻音乐", "摇滚"];
const INSTRUMENTS: [&str; 5] = ["钢琴", "吉他", "合成器", "电钢琴", "八音盒"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Score {
    pub bpm: u32,
    pub style: String,
    /// Pitch class, C = 0.
    pub key: u8,
    pub minor: bool,
    /// One diatonic chord degree per 4/4 measure.
    pub chords: Vec<u8>,
    /// Eighth-note slots: scale degrees 1–14, 0 = rest, -1 = tie.
    pub melody: Vec<i8>,
    pub instrument: String,
    pub drums: bool,
}

impl Score {
    pub fn validate(&self) -> Result<(), String> {
        if !(60..=180).contains(&self.bpm) {
            return Err("速度应在 60 至 180 BPM 之间".into());
        }
        if !STYLES.contains(&self.style.as_str())
            || !INSTRUMENTS.contains(&self.instrument.as_str())
        {
            return Err("请使用支持的风格和乐器".into());
        }
        if self.key > 11 {
            return Err("主音应为 0 至 11".into());
        }
        if !(4..=16).contains(&self.chords.len())
            || !self.chords.iter().all(|n| (1..=7).contains(n))
        {
            return Err("请提供 4 至 16 个和弦，级数应为 1 至 7".into());
        }
        if !matches!(self.melody.len(), 32 | 64 | 96 | 128)
            || !self.melody.iter().all(|n| (-1..=14).contains(n))
            || !self.melody.iter().any(|n| *n > 0)
        {
            return Err(
                "旋律需要 32、64、96 或 128 格，音符范围为 -1 至 14，且至少包含一个音".into(),
            );
        }
        Ok(())
    }
}

/// A deterministic musical seed for repeatable exports. No external samples or presets.
struct Rng(u32);

impl Rng {
    fn next(&mut self) -> u32 {
        self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        self.0
    }

    fn pick<T: Copy>(&mut self, choices: &[T]) -> T {
        choices[(self.next() >> 8) as usize % choices.len()]
    }
}

fn requested_tempo(text: &str) -> Option<u32> {
    let (before, after) = text.split_once("bpm")?;
    let left = before
        .trim_end()
        .rsplit(|c: char| !c.is_ascii_digit())
        .next()?;
    let right = after
        .trim_start_matches([' ', ':', '：', '='])
        .split(|c: char| !c.is_ascii_digit())
        .next()?;
    left.parse::<u32>()
        .or_else(|_| right.parse())
        .ok()
        .map(|n| n.clamp(60, 180))
}

pub fn compose(prompt: &str, style: &str, seconds: u32, seed: u32) -> Score {
    let text = prompt.to_lowercase();
    let contains = |words: &[&str]| words.iter().any(|word| text.contains(word));
    let style = STYLES
        .iter()
        .copied()
        .find(|name| *name == style)
        .or_else(|| STYLES.iter().copied().find(|name| text.contains(name)))
        .unwrap_or("流行");
    let mut rng = Rng(text
        .bytes()
        .chain(style.bytes())
        .fold(seed ^ seconds, |n, b| {
            n.rotate_left(5).wrapping_mul(31) ^ u32::from(b)
        }));
    let (tempo, lead) = match style {
        "民谣" => (92, "吉他"),
        "电子" => (126, "合成器"),
        "爵士" => (106, "电钢琴"),
        "轻音乐" => (76, "钢琴"),
        "摇滚" => (138, "吉他"),
        _ => (104, "钢琴"),
    };
    let instrument = if contains(&["电钢琴", "电钢", "rhodes"]) {
        "电钢琴"
    } else if contains(&["八音盒", "音乐盒", "水晶", "music box"]) {
        "八音盒"
    } else if contains(&["钢琴", "piano"]) {
        "钢琴"
    } else if contains(&["吉他", "guitar"]) {
        "吉他"
    } else if contains(&["合成器", "synth"]) {
        "合成器"
    } else {
        lead
    };
    let soft = contains(&[
        "慢", "轻柔", "安静", "舒缓", "放松", "温柔", "冥想", "助眠", "睡", "宁静", "悠扬", "空灵",
        "治愈", "slow", "calm",
    ]);
    let lively = contains(&[
        "欢快",
        "轻快",
        "热血",
        "激昂",
        "快节奏",
        "明快",
        "动感",
        "运动",
        "奔跑",
        "fast",
        "upbeat",
    ]);
    let minor = !contains(&["大调", "明亮", "欢快", "欢乐", "阳光", "major", "happy"])
        && contains(&[
            "小调", "孤独", "失落", "忧", "伤", "思念", "回忆", "夜", "雨", "雪", "离别", "难过",
            "神秘", "紧张", "黑暗", "minor", "sad", "dark",
        ]);
    let drums = !contains(&[
        "无鼓",
        "没有鼓",
        "不要鼓",
        "不加鼓",
        "不要打击",
        "独奏",
        "no drums",
        "助眠",
        "冥想",
    ]) && (contains(&["鼓", "打击", "drum"])
        || (style != "轻音乐" && (!soft || !matches!(style, "民谣" | "流行"))));
    let pace = if soft {
        -18
    } else if lively {
        16
    } else if minor {
        -6
    } else {
        0
    };
    let bpm = requested_tempo(&text).unwrap_or_else(|| {
        (tempo + pace + rng.pick(&[-6i32, -4, -2, 0, 2, 4, 6])).clamp(60, 180) as u32
    });
    let key = rng.pick(&[0, 2, 3, 5, 7, 9, 10]);
    let chords = match (style, minor) {
        ("爵士", false) => [1, 6, 2, 5, 3, 6, 2, 5],
        ("爵士", true) => [1, 4, 7, 3, 6, 2, 5, 1],
        (_, true) => rng.pick(&[
            [1, 6, 3, 7, 4, 1, 6, 5],
            [1, 4, 6, 3, 7, 4, 6, 5],
            [1, 7, 4, 6, 3, 7, 6, 5],
        ]),
        _ => rng.pick(&[
            [1, 3, 4, 5, 6, 3, 2, 5],
            [4, 1, 6, 5, 2, 3, 4, 5],
            [1, 6, 4, 3, 2, 6, 4, 5],
        ]),
    };
    let mut melody = Vec::with_capacity(64);
    let mut last = rng.pick(&[3i8, 5, 8]);
    // Repeat the opening rhythm with a new harmonic answer in the second phrase.
    let mut masks = [0u8; 4];
    for (bar, chord) in chords.iter().copied().enumerate() {
        if bar < 4 {
            masks[bar] = if soft || style == "轻音乐" {
                rng.pick(&[0b0010_1001, 0b0001_0101, 0b0100_1001, 0b0010_0011])
            } else {
                rng.pick(&[
                    0b0101_1001,
                    0b1010_0101,
                    0b0101_0011,
                    0b1011_0101,
                    0b0011_1001,
                ])
            };
        }
        let mut mask = masks[bar % 4];
        if bar % 4 == 3 {
            mask &= 0b0001_1111;
        }
        for step in 0..8 {
            let note = if mask & (1 << step) == 0 {
                if step == 7 && bar % 2 == 1 { 0 } else { -1 }
            } else {
                let target = [5, 7, 6, 5, 8, 10, 8, 5][bar];
                let direction = (target - last).signum();
                let wanted = (last + direction + rng.pick(&[-2, -1, 0, 1, 2])).clamp(2, 12);
                last = if step == 0 || step == 4 {
                    (1i8..=13)
                        .filter(|d| matches!((d - chord as i8).rem_euclid(7), 0 | 2 | 4))
                        .min_by_key(|&d| (d - wanted).abs())
                        .unwrap_or(wanted)
                } else if wanted == last {
                    wanted + 1
                } else {
                    wanted
                };
                last
            };
            melody.push(note);
        }
    }
    Score {
        bpm,
        key,
        style: style.into(),
        minor,
        chords: chords.to_vec(),
        melody,
        instrument: instrument.into(),
        drums,
    }
}
