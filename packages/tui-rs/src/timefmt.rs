//! Minimal ISO-8601 UTC parsing and "age" text (no chrono dependency).
pub fn parse_iso(s: &str) -> Option<i64> {
    // YYYY-MM-DDTHH:MM:SS[.fff]Z
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let num = |a: usize, z: usize| s.get(a..z)?.parse::<i64>().ok();
    let (y, m, d, hh, mm, ss) = (num(0, 4)?, num(5, 7)?, num(8, 10)?, num(11, 13)?, num(14, 16)?, num(17, 19)?);
    // days from civil (Howard Hinnant)
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(days * 86400 + hh * 3600 + mm * 60 + ss)
}
pub fn age_text(iso: Option<&str>, now: i64) -> String {
    let Some(t) = iso.and_then(parse_iso) else { return "-".into() };
    let m = ((now - t).max(0)) / 60;
    if m < 1 {
        "now".into()
    } else if m < 60 {
        format!("{m}m")
    } else if m < 48 * 60 {
        format!("{}h", m / 60)
    } else if m / 1440 < 60 {
        format!("{}d", m / 1440)
    } else {
        format!("{}mo", m / 43200)
    }
}
pub fn date_of(iso: &str) -> &str {
    iso.get(0..10).unwrap_or(iso)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_and_ages() {
        let a = parse_iso("2026-10-18T12:00:00.000Z").unwrap();
        let b = parse_iso("2026-10-18T10:00:00Z").unwrap();
        assert_eq!(a - b, 7200);
        assert_eq!(age_text(Some("2026-10-18T10:00:00Z"), a), "2h");
        assert_eq!(age_text(Some("2026-10-10T12:00:00Z"), a), "8d");
        assert_eq!(age_text(None, a), "-");
        assert_eq!(parse_iso("1970-01-01T00:00:00Z"), Some(0));
    }
}
