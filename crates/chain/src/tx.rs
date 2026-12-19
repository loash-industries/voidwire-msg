//! Sui programmable transactions, encoded as `TransactionData::V1` BCS by
//! hand. These are Sui's own enums (Sui types are BCS enums), unlike the
//! Voidwire Msg formats, which never use them.

use voidwire_msg_protocol::bcs::{Bcs, Writer};
use voidwire_msg_protocol::Address;

/// `(object ID, version, digest)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ObjectRef {
    pub id: Address,
    pub version: u64,
    pub digest: [u8; 32],
}

impl ObjectRef {
    fn encode(&self, w: &mut Writer) {
        w.put(&self.id);
        self.version.encode(w);
        // ObjectDigest serializes as length-prefixed bytes.
        w.bytes(&self.digest);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallArg {
    Pure(Vec<u8>),
    ImmOrOwned(ObjectRef),
    Shared {
        id: Address,
        initial_shared_version: u64,
        mutable: bool,
    },
    Receiving(ObjectRef),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Argument {
    GasCoin,
    Input(u16),
    Result(u16),
    NestedResult(u16, u16),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TypeTag {
    Bool,
    U8,
    U16,
    U32,
    U64,
    U128,
    U256,
    Address,
    Vector(Box<TypeTag>),
    Struct {
        address: Address,
        module: String,
        name: String,
        type_params: Vec<TypeTag>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    MoveCall {
        package: Address,
        module: String,
        function: String,
        type_args: Vec<TypeTag>,
        args: Vec<Argument>,
    },
    TransferObjects(Vec<Argument>, Argument),
    SplitCoins(Argument, Vec<Argument>),
    MergeCoins(Argument, Vec<Argument>),
    MakeMoveVec(Option<TypeTag>, Vec<Argument>),
}

/// A programmable transaction block under construction.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ptb {
    pub inputs: Vec<CallArg>,
    pub commands: Vec<Command>,
}

impl Ptb {
    pub fn input(&mut self, arg: CallArg) -> Argument {
        self.inputs.push(arg);
        Argument::Input((self.inputs.len() - 1) as u16)
    }
    /// A pure input holding the BCS of `v`.
    pub fn pure(&mut self, v: &impl Bcs) -> Argument {
        self.input(CallArg::Pure(v.to_bcs()))
    }
    pub fn pure_bytes(&mut self, bcs: Vec<u8>) -> Argument {
        self.input(CallArg::Pure(bcs))
    }
    pub fn command(&mut self, c: Command) -> Argument {
        self.commands.push(c);
        Argument::Result((self.commands.len() - 1) as u16)
    }
    pub fn move_call(
        &mut self,
        package: Address,
        module: &str,
        function: &str,
        type_args: Vec<TypeTag>,
        args: Vec<Argument>,
    ) -> Argument {
        self.command(Command::MoveCall {
            package,
            module: module.into(),
            function: function.into(),
            type_args,
            args,
        })
    }
}

/// The Sui clock, shared object 0x6.
pub fn clock() -> CallArg {
    let mut id = [0u8; 32];
    id[31] = 6;
    CallArg::Shared {
        id,
        initial_shared_version: 1,
        mutable: false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransactionData {
    pub ptb: Ptb,
    pub sender: Address,
    pub gas_payment: Vec<ObjectRef>,
    pub gas_owner: Address,
    pub gas_price: u64,
    pub gas_budget: u64,
}

fn uleb_vec<T>(w: &mut Writer, items: &[T], f: impl Fn(&T, &mut Writer)) {
    w.uleb(items.len() as u64);
    for i in items {
        f(i, w);
    }
}

fn encode_arg(a: &Argument, w: &mut Writer) {
    match *a {
        Argument::GasCoin => w.uleb(0),
        Argument::Input(i) => {
            w.uleb(1);
            i.encode(w)
        }
        Argument::Result(i) => {
            w.uleb(2);
            i.encode(w)
        }
        Argument::NestedResult(i, j) => {
            w.uleb(3);
            i.encode(w);
            j.encode(w)
        }
    }
}

fn encode_type(t: &TypeTag, w: &mut Writer) {
    match t {
        TypeTag::Bool => w.uleb(0),
        TypeTag::U8 => w.uleb(1),
        TypeTag::U64 => w.uleb(2),
        TypeTag::U128 => w.uleb(3),
        TypeTag::Address => w.uleb(4),
        TypeTag::Vector(inner) => {
            w.uleb(6);
            encode_type(inner, w)
        }
        TypeTag::Struct {
            address,
            module,
            name,
            type_params,
        } => {
            w.uleb(7);
            w.put(address);
            module.encode(w);
            name.encode(w);
            uleb_vec(w, type_params, encode_type);
        }
        TypeTag::U16 => w.uleb(8),
        TypeTag::U32 => w.uleb(9),
        TypeTag::U256 => w.uleb(10),
    }
}

fn encode_call_arg(c: &CallArg, w: &mut Writer) {
    match c {
        CallArg::Pure(b) => {
            w.uleb(0);
            w.bytes(b)
        }
        CallArg::ImmOrOwned(r) => {
            w.uleb(1);
            w.uleb(0);
            r.encode(w)
        }
        CallArg::Shared {
            id,
            initial_shared_version,
            mutable,
        } => {
            w.uleb(1);
            w.uleb(1);
            w.put(id);
            initial_shared_version.encode(w);
            mutable.encode(w)
        }
        CallArg::Receiving(r) => {
            w.uleb(1);
            w.uleb(2);
            r.encode(w)
        }
    }
}

fn encode_command(c: &Command, w: &mut Writer) {
    match c {
        Command::MoveCall {
            package,
            module,
            function,
            type_args,
            args,
        } => {
            w.uleb(0);
            w.put(package);
            module.encode(w);
            function.encode(w);
            uleb_vec(w, type_args, encode_type);
            uleb_vec(w, args, encode_arg);
        }
        Command::TransferObjects(objs, to) => {
            w.uleb(1);
            uleb_vec(w, objs, encode_arg);
            encode_arg(to, w)
        }
        Command::SplitCoins(coin, amounts) => {
            w.uleb(2);
            encode_arg(coin, w);
            uleb_vec(w, amounts, encode_arg)
        }
        Command::MergeCoins(coin, others) => {
            w.uleb(3);
            encode_arg(coin, w);
            uleb_vec(w, others, encode_arg)
        }
        Command::MakeMoveVec(t, elems) => {
            w.uleb(5);
            match t {
                None => w.uleb(0),
                Some(t) => {
                    w.uleb(1);
                    encode_type(t, w)
                }
            }
            uleb_vec(w, elems, encode_arg)
        }
    }
}

/// A transaction's digest, base58, from its `TransactionData` BCS: Sui
/// hashes the type name and the bytes. Known before execution, so a caller
/// can save it first and find the transaction after a crash.
pub fn transaction_digest(tx_bcs: &[u8]) -> String {
    voidwire_msg_protocol::encoding::base58(&voidwire_msg_protocol::hash::blake2b256(&[
        b"TransactionData::",
        tx_bcs,
    ]))
}

impl TransactionData {
    pub fn to_bcs(&self) -> Vec<u8> {
        let mut w = Writer::new();
        w.uleb(0); // TransactionData::V1
        w.uleb(0); // TransactionKind::ProgrammableTransaction
        uleb_vec(&mut w, &self.ptb.inputs, encode_call_arg);
        uleb_vec(&mut w, &self.ptb.commands, encode_command);
        w.put(&self.sender);
        uleb_vec(&mut w, &self.gas_payment, |r, w| r.encode(w));
        w.put(&self.gas_owner);
        self.gas_price.encode(&mut w);
        self.gas_budget.encode(&mut w);
        w.uleb(0); // TransactionExpiration::None
        w.finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(b: u8) -> Address {
        [b; 32]
    }

    /// A transaction touching every encoding here. The expected bytes were
    /// produced by this encoder and decoded and re-encoded unchanged by
    /// `bcs.TransactionData` from @mysten/sui 3.2.0.
    fn sample() -> TransactionData {
        let mut ptb = Ptb::default();
        let cap = ptb.input(CallArg::ImmOrOwned(ObjectRef {
            id: addr(0x11),
            version: 7,
            digest: [0x22; 32],
        }));
        let n = ptb.pure(&42u64);
        let prev = ptb.pure(&Some([0x33u8; 32]));
        let s = ptb.pure(&"bloom".to_string());
        let c0 = ptb.pure(&vec![1u8, 2, 3]);
        let c1 = ptb.pure(&vec![4u8]);
        let clk = ptb.input(clock());
        let recv = ptb.input(CallArg::Receiving(ObjectRef {
            id: addr(0x44),
            version: 9,
            digest: [0x55; 32],
        }));
        let shared_mut = ptb.input(CallArg::Shared {
            id: addr(0x66),
            initial_shared_version: 300,
            mutable: true,
        });
        let v = ptb.command(Command::MakeMoveVec(
            Some(TypeTag::Vector(Box::new(TypeTag::U8))),
            vec![c0, c1],
        ));
        let coin_t = TypeTag::Struct {
            address: {
                let mut a = [0; 32];
                a[31] = 2;
                a
            },
            module: "sui".into(),
            name: "SUI".into(),
            type_params: vec![],
        };
        ptb.move_call(
            addr(0x77),
            "gateway",
            "announce",
            vec![
                coin_t,
                TypeTag::U16,
                TypeTag::U32,
                TypeTag::U256,
                TypeTag::Bool,
                TypeTag::Address,
                TypeTag::U128,
            ],
            vec![cap, n, prev, s, v, clk, recv, shared_mut],
        );
        let split = ptb.command(Command::SplitCoins(Argument::GasCoin, vec![n]));
        ptb.command(Command::MergeCoins(
            Argument::GasCoin,
            vec![Argument::NestedResult(1, 0)],
        ));
        ptb.command(Command::MakeMoveVec(None, vec![cap]));
        ptb.command(Command::TransferObjects(vec![split], Argument::Input(0)));
        TransactionData {
            ptb,
            sender: addr(0x88),
            gas_payment: vec![ObjectRef {
                id: addr(0x99),
                version: 1_000_000,
                digest: [0xaa; 32],
            }],
            gas_owner: addr(0xbb),
            gas_price: 1000,
            gas_budget: 50_000_000,
        }
    }

    const SAMPLE_DIGEST: &str = "8Y6ssuwi9p65yrHDSJqYMkEQsjD5xeqfSSWd5tf263xC";

    const SAMPLE_HEX: &[&str] = &[
        "000009010011111111111111111111111111111111111111111111111111111111111111110700000000000000202222",
        "22222222222222222222222222222222222222222222222222222222222200082a000000000000000021013333333333",
        "333333333333333333333333333333333333333333333333333333000605626c6f6f6d00040301020300020104010100",
        "000000000000000000000000000000000000000000000000000000000000060100000000000000000102444444444444",
        "444444444444444444444444444444444444444444444444444409000000000000002055555555555555555555555555",
        "555555555555555555555555555555555555550101666666666666666666666666666666666666666666666666666666",
        "66666666662c010000000000000106050106010201040001050000777777777777777777777777777777777777777777",
        "7777777777777777777777076761746577617908616e6e6f756e63650707000000000000000000000000000000000000",
        "000000000000000000000000000203737569035355490008090a00040308010000010100010200010300020000010600",
        "010700010800020001010100030001030100000005000101000001010202000100008888888888888888888888888888",
        "888888888888888888888888888888888888019999999999999999999999999999999999999999999999999999999999",
        "99999940420f000000000020aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbb",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbe80300000000000080f0fa020000000000",
    ];

    #[test]
    fn digest_matches_mysten_sui() {
        // TransactionDataBuilder.getDigestFromBytes from @mysten/sui 3.2.0.
        assert_eq!(transaction_digest(&sample().to_bcs()), SAMPLE_DIGEST);
    }

    #[test]
    fn matches_mysten_sui_bcs() {
        assert_eq!(
            voidwire_msg_protocol::encoding::hex(&sample().to_bcs()),
            SAMPLE_HEX.concat()
        );
    }
}
