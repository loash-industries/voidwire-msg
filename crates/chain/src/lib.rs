//! Sui and Walrus adapters for the Voidwire Msg gateway (spec 7.9 `chain/`).
//!
//! Everything goes over HTTPS: Sui's GraphQL API for reads, transaction
//! execution and signature checks, and the Walrus publisher for storing
//! quilts. Transactions are built and signed here, without the Sui SDK.

pub mod gateway;
pub mod graphql;
pub mod http;
pub mod keys;
pub mod objects;
pub mod ou;
pub mod staking;
pub mod threads;
pub mod tx;
pub mod verify;
pub mod walrus;

use std::fmt;

#[derive(Debug, Clone)]
pub enum Error {
    Http(String),
    Status(u16, String),
    GraphQl(String),
    Decode(String),
    Key(String),
    Tx(String),
    Walrus(String),
    NotFound(String),
    Unsupported(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Http(m) => write!(f, "http: {m}"),
            Error::Status(s, m) => write!(f, "http status {s}: {m}"),
            Error::GraphQl(m) => write!(f, "graphql: {m}"),
            Error::Decode(m) => write!(f, "decode: {m}"),
            Error::Key(m) => write!(f, "key: {m}"),
            Error::Tx(m) => write!(f, "transaction: {m}"),
            Error::Walrus(m) => write!(f, "walrus: {m}"),
            Error::NotFound(m) => write!(f, "not found: {m}"),
            Error::Unsupported(m) => write!(f, "unsupported: {m}"),
        }
    }
}

impl std::error::Error for Error {}
