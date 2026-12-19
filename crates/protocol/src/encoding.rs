//! Text encodings used on the wire: hex for addresses, base64url for bytes in
//! JSON and patch names, standard base64 for Sui GraphQL, base58 for Sui
//! digests and bech32 for `suiprivkey` keys. Hand-rolled to avoid dependencies.

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodeError(pub &'static str);

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for DecodeError {}

// ---------- hex ----------

const HEX: &[u8; 16] = b"0123456789abcdef";

pub fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 15) as usize] as char);
    }
    s
}

/// `0x`-prefixed lowercase hex, the form for addresses and object IDs.
pub fn hex0x(bytes: &[u8]) -> String {
    format!("0x{}", hex(bytes))
}

fn hex_val(c: u8) -> Result<u8, DecodeError> {
    match c {
        b'0'..=b'9' => Ok(c - b'0'),
        b'a'..=b'f' => Ok(c - b'a' + 10),
        b'A'..=b'F' => Ok(c - b'A' + 10),
        _ => Err(DecodeError("invalid hex digit")),
    }
}

/// Decodes hex with an optional `0x` prefix.
pub fn from_hex(s: &str) -> Result<Vec<u8>, DecodeError> {
    let s = s.strip_prefix("0x").unwrap_or(s).as_bytes();
    if s.len() % 2 != 0 {
        return Err(DecodeError("odd hex length"));
    }
    s.chunks(2)
        .map(|p| Ok(hex_val(p[0])? << 4 | hex_val(p[1])?))
        .collect()
}

/// Parses a 32-byte Sui address or object ID. Short forms like `0x6` are
/// left-padded with zeros, as Sui does.
pub fn parse_address(s: &str) -> Result<[u8; 32], DecodeError> {
    let body = s
        .strip_prefix("0x")
        .ok_or(DecodeError("address must start with 0x"))?;
    if body.is_empty() || body.len() > 64 {
        return Err(DecodeError("address must have 1 to 64 hex digits"));
    }
    let padded = format!("{body:0>64}");
    let v = from_hex(&padded)?;
    Ok(v.try_into().expect("64 hex digits"))
}

// ---------- base64 ----------

const B64_STD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn b64_encode(bytes: &[u8], alphabet: &[u8; 64], pad: bool) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = match chunk.len() {
            3 => (chunk[0] as u32) << 16 | (chunk[1] as u32) << 8 | chunk[2] as u32,
            2 => (chunk[0] as u32) << 16 | (chunk[1] as u32) << 8,
            _ => (chunk[0] as u32) << 16,
        };
        let chars = chunk.len() + 1;
        for i in 0..4 {
            if i < chars {
                out.push(alphabet[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else if pad {
                out.push('=');
            }
        }
    }
    out
}

fn b64_decode(s: &str, url: bool) -> Result<Vec<u8>, DecodeError> {
    let s = s.trim_end_matches('=').as_bytes();
    if s.len() % 4 == 1 {
        return Err(DecodeError("invalid base64 length"));
    }
    let val = |c: u8| -> Result<u32, DecodeError> {
        Ok(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' if !url => 62,
            b'/' if !url => 63,
            b'-' if url => 62,
            b'_' if url => 63,
            _ => return Err(DecodeError("invalid base64 character")),
        } as u32)
    };
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    for chunk in s.chunks(4) {
        let mut n = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            n |= val(c)? << (18 - 6 * i);
        }
        let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
        let take = chunk.len() - 1;
        out.extend_from_slice(&bytes[..take]);
        // Reject non-canonical trailing bits, so each value has one encoding.
        let leftover_bits = match chunk.len() {
            2 => n & 0xffff,
            3 => n & 0xff,
            _ => 0,
        };
        if leftover_bits != 0 {
            return Err(DecodeError("non-canonical base64"));
        }
    }
    Ok(out)
}

/// base64url without padding: bytes in JSON, message IDs, patch names.
pub fn b64url(bytes: &[u8]) -> String {
    b64_encode(bytes, B64_URL, false)
}

/// Decodes base64url, with or without padding.
pub fn from_b64url(s: &str) -> Result<Vec<u8>, DecodeError> {
    b64_decode(s, true)
}

/// Standard base64 with padding: Sui GraphQL and the Seal session message.
pub fn b64std(bytes: &[u8]) -> String {
    b64_encode(bytes, B64_STD, true)
}

pub fn from_b64std(s: &str) -> Result<Vec<u8>, DecodeError> {
    b64_decode(s, false)
}

// ---------- base58 (Bitcoin alphabet, used for Sui digests) ----------

const B58: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

pub fn base58(bytes: &[u8]) -> String {
    let zeros = bytes.iter().take_while(|&&b| b == 0).count();
    let mut digits: Vec<u8> = Vec::with_capacity(bytes.len() * 138 / 100 + 1);
    for &b in &bytes[zeros..] {
        let mut carry = b as u32;
        for d in digits.iter_mut() {
            carry += (*d as u32) << 8;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let mut s = String::with_capacity(zeros + digits.len());
    s.extend(std::iter::repeat_n('1', zeros));
    s.extend(digits.iter().rev().map(|&d| B58[d as usize] as char));
    s
}

pub fn from_base58(s: &str) -> Result<Vec<u8>, DecodeError> {
    let zeros = s.bytes().take_while(|&c| c == b'1').count();
    let mut bytes: Vec<u8> = Vec::with_capacity(s.len());
    for c in s.bytes().skip(zeros) {
        let mut carry = B58
            .iter()
            .position(|&a| a == c)
            .ok_or(DecodeError("invalid base58 character"))? as u32;
        for b in bytes.iter_mut() {
            carry += (*b as u32) * 58;
            *b = carry as u8;
            carry >>= 8;
        }
        while carry > 0 {
            bytes.push(carry as u8);
            carry >>= 8;
        }
    }
    let mut out = vec![0u8; zeros];
    out.extend(bytes.iter().rev());
    Ok(out)
}

/// Decodes a 32-byte base58 digest (transaction or object digest).
pub fn digest_from_base58(s: &str) -> Result<[u8; 32], DecodeError> {
    from_base58(s)?
        .try_into()
        .map_err(|_| DecodeError("digest must be 32 bytes"))
}

// ---------- bech32 (BIP 173), for suiprivkey keys ----------

const BECH32: &[u8; 32] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";

fn bech32_polymod(values: &[u8]) -> u32 {
    const GEN: [u32; 5] = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let mut chk = 1u32;
    for &v in values {
        let b = chk >> 25;
        chk = (chk & 0x1ffffff) << 5 ^ v as u32;
        for (i, g) in GEN.iter().enumerate() {
            if (b >> i) & 1 == 1 {
                chk ^= g;
            }
        }
    }
    chk
}

fn bech32_hrp_expand(hrp: &str) -> Vec<u8> {
    let mut v: Vec<u8> = hrp.bytes().map(|c| c >> 5).collect();
    v.push(0);
    v.extend(hrp.bytes().map(|c| c & 31));
    v
}

fn convert_bits(data: &[u8], from: u32, to: u32, pad: bool) -> Result<Vec<u8>, DecodeError> {
    let (mut acc, mut bits) = (0u32, 0u32);
    let maxv = (1u32 << to) - 1;
    let mut out = Vec::new();
    for &v in data {
        acc = acc << from | v as u32;
        bits += from;
        while bits >= to {
            bits -= to;
            out.push((acc >> bits & maxv) as u8);
        }
    }
    if pad {
        if bits > 0 {
            out.push((acc << (to - bits) & maxv) as u8);
        }
    } else if bits >= from || (acc << (to - bits) & maxv) != 0 {
        return Err(DecodeError("invalid bech32 padding"));
    }
    Ok(out)
}

/// Decodes a bech32 string into its human-readable part and data bytes.
pub fn from_bech32(s: &str) -> Result<(String, Vec<u8>), DecodeError> {
    let lower = s.to_ascii_lowercase();
    if lower != s && s.to_ascii_uppercase() != s {
        return Err(DecodeError("mixed-case bech32"));
    }
    let pos = lower
        .rfind('1')
        .ok_or(DecodeError("bech32 separator missing"))?;
    let (hrp, data) = (&lower[..pos], &lower[pos + 1..]);
    if hrp.is_empty() || data.len() < 6 {
        return Err(DecodeError("bech32 too short"));
    }
    let values = data
        .bytes()
        .map(|c| BECH32.iter().position(|&a| a == c).map(|p| p as u8))
        .collect::<Option<Vec<u8>>>()
        .ok_or(DecodeError("invalid bech32 character"))?;
    let mut check = bech32_hrp_expand(hrp);
    check.extend(&values);
    if bech32_polymod(&check) != 1 {
        return Err(DecodeError("bad bech32 checksum"));
    }
    let bytes = convert_bits(&values[..values.len() - 6], 5, 8, false)?;
    Ok((hrp.to_string(), bytes))
}

pub fn bech32(hrp: &str, data: &[u8]) -> String {
    let values = convert_bits(data, 8, 5, true).expect("padding allowed");
    let mut check = bech32_hrp_expand(hrp);
    check.extend(&values);
    check.extend([0u8; 6]);
    let pm = bech32_polymod(&check) ^ 1;
    let mut s = format!("{hrp}1");
    s.extend(values.iter().map(|&v| BECH32[v as usize] as char));
    s.extend((0..6).map(|i| BECH32[(pm >> (5 * (5 - i)) & 31) as usize] as char));
    s
}

// ---------- time ----------

/// Formats milliseconds since the Unix epoch like JavaScript's
/// `Date.prototype.toISOString`, for example `2026-12-18T12:00:00.000Z`.
pub fn iso8601_ms(ms: u64) -> String {
    let (y, mo, d, h, mi, s) = civil(ms / 1000);
    format!(
        "{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{:03}Z",
        ms % 1000
    )
}

/// `YYYY-MM-DD HH:MM:SS UTC`, the creation time in Seal's session key message.
pub fn seal_time(ms: u64) -> String {
    let (y, mo, d, h, mi, s) = civil(ms / 1000);
    format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02} UTC")
}

fn civil(secs: u64) -> (i64, u32, u32, u32, u32, u32) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    (
        y,
        m,
        d,
        (rem / 3600) as u32,
        (rem / 60 % 60) as u32,
        (rem % 60) as u32,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_roundtrip() {
        for n in 0..40u8 {
            let v: Vec<u8> = (0..n).map(|i| i.wrapping_mul(37)).collect();
            assert_eq!(from_b64url(&b64url(&v)).unwrap(), v);
            assert_eq!(from_b64std(&b64std(&v)).unwrap(), v);
        }
        assert_eq!(b64std(b"foobar"), "Zm9vYmFy");
        assert_eq!(b64std(b"fo"), "Zm8=");
        assert_eq!(b64url(&[0xfb, 0xff]), "-_8");
        assert!(from_b64url("-_9").is_err(), "non-canonical trailing bits");
    }

    #[test]
    fn base58_known() {
        assert_eq!(base58(b"hello world"), "StV1DL6CwTryKyV");
        assert_eq!(from_base58("StV1DL6CwTryKyV").unwrap(), b"hello world");
        assert_eq!(base58(&[0, 0, 1]), "112");
        assert_eq!(from_base58("112").unwrap(), vec![0, 0, 1]);
    }

    #[test]
    fn bech32_roundtrip() {
        let data: Vec<u8> = (0..33).collect();
        let s = bech32("suiprivkey", &data);
        assert_eq!(from_bech32(&s).unwrap(), ("suiprivkey".to_string(), data));
        // BIP 173 valid test vector.
        assert!(from_bech32("A12UEL5L").is_ok());
        assert!(from_bech32("a12uel5x").is_err());
    }

    #[test]
    fn times() {
        assert_eq!(iso8601_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso8601_ms(1_797_620_400_350), "2026-12-18T19:00:00.350Z");
        assert_eq!(seal_time(951_782_400_000), "2000-02-29 00:00:00 UTC");
    }

    #[test]
    fn addresses() {
        let a = parse_address("0x6").unwrap();
        assert_eq!(a[31], 6);
        assert!(a[..31].iter().all(|&b| b == 0));
        assert_eq!(hex0x(&a[30..]), "0x0006");
    }
}
