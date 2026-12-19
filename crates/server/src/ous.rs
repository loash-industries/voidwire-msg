//! Armature OUs that `ou` and `members-ou` threads rely on, cached (spec
//! 6.1). A board change or an `encrypt_epoch` bump doesn't touch the Thread
//! object, so each OU is read again at least every `[sui] ou_refresh`.
//! A board answer is kept while the OU's `roster_version` stays the same,
//! since every board change advances it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use voidwire_msg_chain::graphql::Sui;
use voidwire_msg_chain::ou::{is_board_member, read_ou, Ou};
use voidwire_msg_chain::Error;
use voidwire_msg_protocol::Address;

/// A read of an OU, and when it was made. `None`: no object with that ID.
type Cached = (Instant, Option<Arc<Ou>>);

pub struct OuCache {
    sui: Sui,
    /// Armature's original package ID. OUs are `<armature>::ou::OU`.
    armature: Address,
    refresh: Duration,
    ous: Mutex<HashMap<Address, Cached>>,
    /// (OU, address) → (the `roster_version` it was read at, on the board).
    board: Mutex<HashMap<(Address, Address), (u64, bool)>>,
}

impl OuCache {
    pub fn new(sui: Sui, armature: Address, refresh: Duration) -> Self {
        Self {
            sui,
            armature,
            refresh,
            ous: Mutex::default(),
            board: Mutex::default(),
        }
    }

    /// False when no Armature package is configured: OU scopes can't be
    /// checked.
    pub fn enabled(&self) -> bool {
        self.armature != [0; 32]
    }

    /// The OU, read again if it's older than `ou_refresh`, or always when
    /// `fresh`. `None` if no object has that ID.
    pub async fn get(&self, id: &Address, fresh: bool) -> Result<Option<Arc<Ou>>, Error> {
        if !fresh {
            if let Some((at, v)) = self.ous.lock().unwrap().get(id) {
                if at.elapsed() < self.refresh {
                    return Ok(v.clone());
                }
            }
        }
        let ou = read_ou(&self.sui, &self.armature, id).await?.map(Arc::new);
        let mut ous = self.ous.lock().unwrap();
        if ous.len() > 50_000 {
            ous.retain(|_, (at, _)| at.elapsed() < self.refresh);
        }
        ous.insert(*id, (Instant::now(), ou.clone()));
        Ok(ou)
    }

    /// `ou::is_governance_member(ou, who)`, as of the OU's latest read.
    /// `fresh` reads the OU again first.
    pub async fn on_board(&self, id: &Address, who: &Address, fresh: bool) -> Result<bool, Error> {
        let Some(ou) = self.get(id, fresh).await? else {
            return Ok(false);
        };
        let Some(board) = &ou.board else {
            return Ok(false);
        };
        if let Some((rv, yes)) = self.board.lock().unwrap().get(&(*id, *who)) {
            if *rv == board.roster_version {
                return Ok(*yes);
            }
        }
        let yes = is_board_member(&self.sui, &ou, who).await?;
        let mut b = self.board.lock().unwrap();
        if b.len() > 200_000 {
            b.clear();
        }
        b.insert((*id, *who), (board.roster_version, yes));
        Ok(yes)
    }
}
