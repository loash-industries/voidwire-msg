//! A small BCS codec. Strict on decode: canonical ULEB128 lengths, booleans
//! and option tags of 0 or 1, valid UTF-8, and lengths bounded by the input,
//! so hostile lengths can't force large allocations.

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    Eof,
    NonCanonicalUleb,
    LengthOverflow,
    BadBool(u8),
    BadOptionTag(u8),
    BadUtf8,
    TrailingBytes(usize),
    Invalid(&'static str),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Eof => f.write_str("unexpected end of input"),
            Error::NonCanonicalUleb => f.write_str("non-canonical ULEB128"),
            Error::LengthOverflow => f.write_str("length out of range"),
            Error::BadBool(b) => write!(f, "invalid bool byte {b}"),
            Error::BadOptionTag(b) => write!(f, "invalid option tag {b}"),
            Error::BadUtf8 => f.write_str("invalid UTF-8"),
            Error::TrailingBytes(n) => write!(f, "{n} trailing bytes"),
            Error::Invalid(m) => f.write_str(m),
        }
    }
}
impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;

/// BCS sequences are capped at 2^31 - 1 elements.
const MAX_LEN: u64 = (1 << 31) - 1;

#[derive(Default)]
pub struct Writer {
    pub buf: Vec<u8>,
}

impl Writer {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn uleb(&mut self, mut v: u64) {
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                self.buf.push(b);
                return;
            }
            self.buf.push(b | 0x80);
        }
    }
    pub fn put(&mut self, b: &[u8]) {
        self.buf.extend_from_slice(b);
    }
    /// Length-prefixed bytes (`vector<u8>`).
    pub fn bytes(&mut self, b: &[u8]) {
        self.uleb(b.len() as u64);
        self.put(b);
    }
    pub fn finish(self) -> Vec<u8> {
        self.buf
    }
}

pub struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }
    pub fn position(&self) -> usize {
        self.pos
    }
    pub fn remaining(&self) -> usize {
        self.data.len() - self.pos
    }
    pub fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        if self.remaining() < n {
            return Err(Error::Eof);
        }
        let s = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    pub fn byte(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    pub fn uleb(&mut self) -> Result<u64> {
        let mut v: u64 = 0;
        for shift in (0..64).step_by(7) {
            let b = self.byte()?;
            let digit = (b & 0x7f) as u64;
            if shift == 63 && digit > 1 {
                return Err(Error::LengthOverflow);
            }
            v |= digit << shift;
            if b & 0x80 == 0 {
                if shift > 0 && digit == 0 {
                    return Err(Error::NonCanonicalUleb);
                }
                return Ok(v);
            }
        }
        Err(Error::LengthOverflow)
    }
    /// A sequence length, checked against what's left of the input so a
    /// hostile length can't trigger a huge allocation. `min_elem` is the
    /// smallest encoded size of one element.
    pub fn len(&mut self, min_elem: usize) -> Result<usize> {
        let n = self.uleb()?;
        if n > MAX_LEN || (n as usize).saturating_mul(min_elem.max(1)) > self.remaining() {
            return Err(Error::LengthOverflow);
        }
        Ok(n as usize)
    }
    pub fn bytes(&mut self) -> Result<&'a [u8]> {
        let n = self.len(1)?;
        self.take(n)
    }
    pub fn finish(&self) -> Result<()> {
        match self.remaining() {
            0 => Ok(()),
            n => Err(Error::TrailingBytes(n)),
        }
    }
}

pub trait Bcs: Sized {
    fn encode(&self, w: &mut Writer);
    fn decode(r: &mut Reader) -> Result<Self>;

    /// Smallest encoded size, used to bound sequence lengths.
    const MIN_SIZE: usize = 1;

    // Sequence hooks, overridden by u8 so `Vec<u8>` is a plain copy.
    fn encode_seq(items: &[Self], w: &mut Writer) {
        w.uleb(items.len() as u64);
        for i in items {
            i.encode(w);
        }
    }
    fn decode_seq(r: &mut Reader) -> Result<Vec<Self>> {
        let n = r.len(Self::MIN_SIZE)?;
        let mut v = Vec::with_capacity(n.min(4096));
        for _ in 0..n {
            v.push(Self::decode(r)?);
        }
        Ok(v)
    }

    fn to_bcs(&self) -> Vec<u8> {
        let mut w = Writer::new();
        self.encode(&mut w);
        w.finish()
    }
    /// Decodes the whole input, rejecting trailing bytes.
    fn from_bcs(bytes: &[u8]) -> Result<Self> {
        let mut r = Reader::new(bytes);
        let v = Self::decode(&mut r)?;
        r.finish()?;
        Ok(v)
    }
}

macro_rules! int_impl {
    ($t:ty, $n:expr) => {
        impl Bcs for $t {
            const MIN_SIZE: usize = $n;
            fn encode(&self, w: &mut Writer) {
                w.put(&self.to_le_bytes());
            }
            fn decode(r: &mut Reader) -> Result<Self> {
                Ok(<$t>::from_le_bytes(r.take($n)?.try_into().unwrap()))
            }
        }
    };
}
int_impl!(u16, 2);
int_impl!(u32, 4);
int_impl!(u64, 8);
int_impl!(u128, 16);

impl Bcs for u8 {
    fn encode(&self, w: &mut Writer) {
        w.buf.push(*self);
    }
    fn decode(r: &mut Reader) -> Result<Self> {
        r.byte()
    }
    fn encode_seq(items: &[Self], w: &mut Writer) {
        w.bytes(items);
    }
    fn decode_seq(r: &mut Reader) -> Result<Vec<Self>> {
        Ok(r.bytes()?.to_vec())
    }
}

impl Bcs for bool {
    fn encode(&self, w: &mut Writer) {
        w.buf.push(*self as u8);
    }
    fn decode(r: &mut Reader) -> Result<Self> {
        match r.byte()? {
            0 => Ok(false),
            1 => Ok(true),
            b => Err(Error::BadBool(b)),
        }
    }
}

impl Bcs for String {
    fn encode(&self, w: &mut Writer) {
        w.bytes(self.as_bytes());
    }
    fn decode(r: &mut Reader) -> Result<Self> {
        String::from_utf8(r.bytes()?.to_vec()).map_err(|_| Error::BadUtf8)
    }
}

impl<const N: usize> Bcs for [u8; N] {
    const MIN_SIZE: usize = N;
    fn encode(&self, w: &mut Writer) {
        w.put(self);
    }
    fn decode(r: &mut Reader) -> Result<Self> {
        Ok(r.take(N)?.try_into().unwrap())
    }
}

impl<T: Bcs> Bcs for Vec<T> {
    fn encode(&self, w: &mut Writer) {
        T::encode_seq(self, w);
    }
    fn decode(r: &mut Reader) -> Result<Self> {
        T::decode_seq(r)
    }
}

impl<T: Bcs> Bcs for Option<T> {
    fn encode(&self, w: &mut Writer) {
        match self {
            None => w.buf.push(0),
            Some(v) => {
                w.buf.push(1);
                v.encode(w);
            }
        }
    }
    fn decode(r: &mut Reader) -> Result<Self> {
        match r.byte()? {
            0 => Ok(None),
            1 => Ok(Some(T::decode(r)?)),
            b => Err(Error::BadOptionTag(b)),
        }
    }
}

impl<A: Bcs, B: Bcs> Bcs for (A, B) {
    fn encode(&self, w: &mut Writer) {
        self.0.encode(w);
        self.1.encode(w);
    }
    fn decode(r: &mut Reader) -> Result<Self> {
        Ok((A::decode(r)?, B::decode(r)?))
    }
}

/// Implements [`Bcs`] for a struct by encoding its fields in order.
#[macro_export]
macro_rules! bcs_struct {
    ($name:ident { $($field:ident),* $(,)? }) => {
        impl $crate::bcs::Bcs for $name {
            fn encode(&self, w: &mut $crate::bcs::Writer) {
                $( $crate::bcs::Bcs::encode(&self.$field, w); )*
            }
            fn decode(r: &mut $crate::bcs::Reader) -> $crate::bcs::Result<Self> {
                Ok(Self { $( $field: $crate::bcs::Bcs::decode(r)?, )* })
            }
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uleb() {
        for v in [0u64, 1, 127, 128, 300, 16_384, MAX_LEN] {
            let mut w = Writer::new();
            w.uleb(v);
            let b = w.finish();
            assert_eq!(Reader::new(&b).uleb().unwrap(), v);
        }
        assert_eq!(
            Reader::new(&[0x80, 0x00]).uleb(),
            Err(Error::NonCanonicalUleb)
        );
    }

    #[test]
    fn hostile_length() {
        // Claims 2^31 - 1 bytes with only 2 present.
        let b = [0xff, 0xff, 0xff, 0xff, 0x07, 1, 2];
        assert_eq!(Vec::<u8>::from_bcs(&b), Err(Error::LengthOverflow));
    }

    #[test]
    fn containers() {
        let v: (Option<u32>, Vec<String>) = (Some(7), vec!["a".into(), "bc".into()]);
        let b = v.to_bcs();
        assert_eq!(b, [1, 7, 0, 0, 0, 2, 1, b'a', 2, b'b', b'c']);
        assert_eq!(<(Option<u32>, Vec<String>)>::from_bcs(&b).unwrap(), v);
        assert!(bool::from_bcs(&[2]).is_err());
        assert!(u8::from_bcs(&[1, 2]).is_err());
    }
}
