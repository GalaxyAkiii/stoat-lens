//! Turns a backend log line into an event for the timeline

use serde_json::{json, Value};

/// Longest title shown in the list, the full line is in the details
const MAX_TITLE: usize = 300;

/// Strips terminal colour codes like `\x1b[32m`
pub fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            // skip parameters up to and including the final letter
            for c in chars.by_ref() {
                if c.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Level words as Rust's tracing, env_logger and most other loggers print them.
/// The printed level beats Railway's guess, which just goes by stdout/stderr.
pub fn level(line: &str, severity: Option<&str>) -> &'static str {
    let head: String = line.chars().take(120).collect();
    let words: Vec<&str> = head.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).collect();
    let has = |list: &[&str]| words.iter().any(|w| list.contains(w));
    if has(&["ERROR", "FATAL", "PANIC", "CRITICAL"]) || head.contains("panicked at") {
        return "error";
    }
    if has(&["WARN", "WARNING"]) {
        return "warning";
    }
    if has(&["DEBUG", "TRACE"]) {
        return "debug";
    }
    if has(&["INFO"]) {
        return "info";
    }
    // docker says stdout or stderr, plenty of apps log everything to stderr
    // so that alone doesn't make it an error
    match severity.map(str::to_ascii_lowercase).as_deref() {
        Some("error" | "err") => "error",
        Some("warn" | "warning") => "warning",
        Some("debug") => "debug",
        _ => "info",
    }
}

/// Railway sends RFC 3339 in UTC, e.g. 2026-12-17T06:19:41.919488890Z
pub fn parse_utc_ms(ts: &str) -> Option<i64> {
    let b = ts.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| ts.get(r)?.parse::<i64>().ok();
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, min, s) = (num(11..13)?, num(14..16)?, num(17..19)?);
    let rest = &ts[19..];
    let ms = match rest.strip_prefix('.') {
        Some(frac) => {
            let digits: String = frac.chars().take_while(char::is_ascii_digit).collect();
            format!("{digits:0<3}")[..3].parse::<i64>().ok()?
        }
        None => 0,
    };
    if !rest.ends_with('Z') {
        return None;
    }
    // days since 1970-01-01, from Howard Hinnant's days_from_civil
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + h) * 60 + min) * 60_000 + s * 1000 + ms)
}

pub fn railway_event(service: &str, timestamp: &str, message: &str, severity: Option<&str>) -> Value {
    server_event("railway", service, timestamp, message, severity)
}

/// `source` is where it came from, railway or docker
pub fn server_event(source: &str, service: &str, timestamp: &str, message: &str, severity: Option<&str>) -> Value {
    let line = strip_ansi(message);
    let one_line = line.split_whitespace().collect::<Vec<_>>().join(" ");
    let title = if one_line.chars().count() > MAX_TITLE {
        format!("{}…", one_line.chars().take(MAX_TITLE - 1).collect::<String>())
    } else if one_line.is_empty() {
        "(empty line)".to_string()
    } else {
        one_line
    };
    json!({
        "id": 0,
        "ts": parse_utc_ms(timestamp).unwrap_or_else(crate::store::now_ms),
        "source": "server",
        "side": "server",
        "level": level(&line, severity),
        "tag": service,
        "title": title,
        "raw": { "kind": "server-log", "source": source, "service": service, "line": line, "severity": severity },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_level_printed_in_the_line() {
        assert_eq!(level("2026-12-21T01:00:00Z ERROR revolt_database: duplicate key", Some("info")), "error");
        assert_eq!(level(" WARN rocket::server: slow request", None), "warning");
        assert_eq!(level("thread 'main' panicked at src/main.rs:4:5", None), "error");
    }

    #[test]
    fn stderr_warnings_stay_warnings() {
        // seen on a real Stoat deploy: Railway marks stderr as error, the line says WARN
        assert_eq!(level(" WARN revolt_database::drivers > mongo-connection: retrying", Some("error")), "warning");
    }

    #[test]
    fn falls_back_to_railways_severity() {
        assert_eq!(level("something broke", Some("error")), "error");
        assert_eq!(level("listening on 0.0.0.0:14702", None), "info");
        // part of a longer word doesn't count
        assert_eq!(level("ERRORS_TOTAL=0", Some("info")), "info");
    }

    #[test]
    fn strips_colours() {
        assert_eq!(strip_ansi("\x1b[32m INFO\x1b[0m started \x1b[1;31mred\x1b[0m"), " INFO started red");
    }

    #[test]
    fn parses_railway_timestamps() {
        assert_eq!(parse_utc_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_utc_ms("2026-12-21T01:00:00.123Z"), Some(1_797_814_800_123));
        assert_eq!(parse_utc_ms("2026-12-17T06:19:41.919488890Z"), Some(1_797_488_381_919));
        assert_eq!(parse_utc_ms("2024-02-29T12:00:00.5Z"), Some(1_709_208_000_500));
        assert_eq!(parse_utc_ms("not a date"), None);
        assert_eq!(parse_utc_ms("2026-12-21T01:00:00+02:00"), None);
    }

    #[test]
    fn builds_a_timeline_event() {
        let e = railway_event("api", "2026-12-21T01:00:00.123Z", "\x1b[32m INFO\x1b[0m   started\n", Some("info"));
        assert_eq!(e["title"], "INFO started");
        assert_eq!(e["ts"], 1_797_814_800_123i64);
        assert_eq!(e["side"], "server");
        assert_eq!(e["tag"], "api");
        assert_eq!(e["raw"]["line"], " INFO   started\n");
    }
}
