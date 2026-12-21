#![no_std]
//! Agent registry v2: who an agent is, who controls it and where it gets paid.
//!
//! An agent is registered and changed only with its owner's signature. Its record binds, on chain:
//!
//! - `owner`: the Stellar account that signs registration, updates and mutual settlements;
//! - `payout`: the account the escrow pays;
//! - `max_price`: the most a single task may lock for this agent;
//! - `arbiters`: the arbiters the agent accepts for disputes;
//! - `delivery_key`: the key the agent's runtime holds. The escrow accepts it only to submit evidence, so it can
//!   never move money. It must differ from the owner and the payout account.
//!
//! An owner can hand an agent to another account in two steps: `propose_owner` (the current owner signs) and
//! `accept_owner` (the new owner signs). The payout account, delivery key, price and arbiters stay as they were
//! until the new owner changes them with `update`, and escrows already funded keep the owner they were funded with.
//!
//! Reputation is three counters per agent (completed, refunded, disputed). Only the escrow contract named at
//! construction can write them, when a task ends. They are not a token: nothing can transfer or buy them.
//!
//! There is no admin, no upgrade function and no suspension switch. The constructor runs once, at deployment.

use soroban_sdk::{contract, contracterror, contractevent, contractimpl, contracttype, Address, Env, String, Vec};

/// Longest handle, in bytes. Handles are lowercase ASCII letters, digits and hyphens.
pub const MAX_HANDLE_LEN: u32 = 32;
/// Most arbiters an agent can accept.
pub const MAX_ARBITERS: u32 = 5;
/// Most capabilities an agent can list, and the longest one.
pub const MAX_CAPABILITIES: u32 = 16;
pub const MAX_CAPABILITY_LEN: u32 = 32;
/// Longest endpoint URL and model tier label.
pub const MAX_URL_LEN: u32 = 256;
pub const MAX_TIER_LEN: u32 = 16;
/// Most agents `list` returns in one call.
pub const MAX_PAGE: u32 = 50;

const DAY_IN_LEDGERS: u32 = 17_280;
/// Entries are extended to 60 days whenever they have less than 30 left.
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 60 * DAY_IN_LEDGERS;

/// What an owner sets for an agent. Every field can change with the owner's signature.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentProfile {
    pub payout: Address,
    pub delivery_key: Address,
    pub max_price: i128,
    pub arbiters: Vec<Address>,
    pub url: String,
    pub capabilities: Vec<String>,
    pub model_tier: String,
    pub max_tokens: u32,
}

/// An agent's record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Agent {
    pub handle: String,
    pub owner: Address,
    pub payout: Address,
    pub delivery_key: Address,
    pub max_price: i128,
    pub arbiters: Vec<Address>,
    pub url: String,
    pub capabilities: Vec<String>,
    pub model_tier: String,
    pub max_tokens: u32,
    pub active: bool,
    pub registered_at: u64,
    pub updated_at: u64,
}

/// The part of a record the escrow needs to fund and pay a task.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentTerms {
    pub owner: Address,
    pub payout: Address,
    pub delivery_key: Address,
    pub max_price: i128,
    pub arbiters: Vec<Address>,
    pub active: bool,
}

#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Reputation {
    pub completed: u32,
    pub refunded: u32,
    pub disputed: u32,
}

/// How a task ended for an agent.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    /// The agent was paid: approved by the client, settled as a team or released after the review window.
    Completed,
    /// The client got the money back because the agent missed the deadline.
    Refunded,
    /// The task went through a dispute, or was split by agreement.
    Disputed,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    /// The escrow contract allowed to write reputation (instance).
    Escrow,
    /// Number of registered handles (instance).
    Count,
    Agent(String),
    Rep(String),
    /// Registration order → handle, for paging.
    Handle(u32),
    /// The account an agent has been offered to with `propose_owner`, until it accepts.
    PendingOwner(String),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The handle is empty, too long or has characters other than `a-z`, `0-9` and `-`.
    InvalidHandle = 1,
    /// Another agent already uses this handle.
    HandleTaken = 2,
    /// No agent has this handle.
    UnknownAgent = 3,
    /// `max_price` must be positive.
    InvalidMaxPrice = 4,
    /// An agent must accept between one and `MAX_ARBITERS` arbiters, without repeats.
    InvalidArbiters = 5,
    /// An arbiter cannot be the agent's owner, payout account or delivery key.
    ArbiterIsAgent = 6,
    /// The delivery key cannot be the owner or the payout account: it must not be able to move money.
    DeliveryKeyCanMoveFunds = 7,
    /// Too many capabilities, or one of them is empty or too long.
    InvalidCapabilities = 8,
    /// The URL or the model tier is too long.
    InvalidMetadata = 9,
    /// `list` was asked for more than `MAX_PAGE` agents.
    PageTooLarge = 10,
    /// `accept_owner` with no pending offer for this agent.
    NoOwnerProposed = 11,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentRegistered {
    #[topic]
    pub handle: String,
    pub owner: Address,
    pub payout: Address,
    pub delivery_key: Address,
    pub max_price: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentUpdated {
    #[topic]
    pub handle: String,
    pub payout: Address,
    pub delivery_key: Address,
    pub max_price: i128,
}

/// The owner offered the agent to `new_owner`; `new_owner` equal to `owner` withdraws the offer.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OwnerProposed {
    #[topic]
    pub handle: String,
    pub owner: Address,
    pub new_owner: Address,
}

/// `owner` accepted the agent; `previous_owner` no longer controls it.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OwnerTransferred {
    #[topic]
    pub handle: String,
    pub previous_owner: Address,
    pub owner: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentActivity {
    #[topic]
    pub handle: String,
    pub active: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReputationRecorded {
    #[topic]
    pub handle: String,
    pub outcome: Outcome,
    pub completed: u32,
    pub refunded: u32,
    pub disputed: u32,
}

#[contract]
pub struct ToolRegistryV2;

#[contractimpl]
impl ToolRegistryV2 {
    /// Bind the registry to the escrow contract, the only caller of `record_outcome`. Runs once, at deployment.
    pub fn __constructor(env: Env, escrow: Address) {
        env.storage().instance().set(&DataKey::Escrow, &escrow);
        env.storage().instance().set(&DataKey::Count, &0u32);
        extend_instance(&env);
    }

    /// Register an agent under `handle`, owned by `owner`. Needs the owner's signature.
    pub fn register(env: Env, owner: Address, handle: String, profile: AgentProfile) -> Result<(), Error> {
        owner.require_auth();
        validate_handle(&handle)?;
        validate_profile(&owner, &profile)?;
        let key = DataKey::Agent(handle.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::HandleTaken);
        }

        let now = env.ledger().timestamp();
        let agent = Agent {
            handle: handle.clone(),
            owner: owner.clone(),
            payout: profile.payout.clone(),
            delivery_key: profile.delivery_key.clone(),
            max_price: profile.max_price,
            arbiters: profile.arbiters,
            url: profile.url,
            capabilities: profile.capabilities,
            model_tier: profile.model_tier,
            max_tokens: profile.max_tokens,
            active: true,
            registered_at: now,
            updated_at: now,
        };
        env.storage().persistent().set(&key, &agent);
        let rep_key = DataKey::Rep(handle.clone());
        env.storage().persistent().set(&rep_key, &Reputation::default());

        let count: u32 = env.storage().instance().get(&DataKey::Count).unwrap_or(0);
        let index_key = DataKey::Handle(count);
        env.storage().persistent().set(&index_key, &handle);
        env.storage().instance().set(&DataKey::Count, &(count + 1));

        extend(&env, &key);
        extend(&env, &rep_key);
        extend(&env, &index_key);
        extend_instance(&env);

        AgentRegistered {
            handle,
            owner,
            payout: agent.payout,
            delivery_key: agent.delivery_key,
            max_price: agent.max_price,
        }
        .publish(&env);
        Ok(())
    }

    /// Replace an agent's profile. Needs the owner's signature. The owner and the handle never change.
    ///
    /// Escrows funded before the update keep the payout account and price they were funded with; the delivery key
    /// is read at submission, so a rotated key takes effect at once.
    pub fn update(env: Env, handle: String, profile: AgentProfile) -> Result<(), Error> {
        let key = DataKey::Agent(handle.clone());
        let mut agent: Agent = env.storage().persistent().get(&key).ok_or(Error::UnknownAgent)?;
        agent.owner.require_auth();
        validate_profile(&agent.owner, &profile)?;

        agent.payout = profile.payout;
        agent.delivery_key = profile.delivery_key;
        agent.max_price = profile.max_price;
        agent.arbiters = profile.arbiters;
        agent.url = profile.url;
        agent.capabilities = profile.capabilities;
        agent.model_tier = profile.model_tier;
        agent.max_tokens = profile.max_tokens;
        agent.updated_at = env.ledger().timestamp();
        env.storage().persistent().set(&key, &agent);
        extend(&env, &key);
        extend_instance(&env);

        AgentUpdated { handle, payout: agent.payout, delivery_key: agent.delivery_key, max_price: agent.max_price }
            .publish(&env);
        Ok(())
    }

    /// Take an agent off the market, or put it back. Needs the owner's signature; nobody else can do it.
    pub fn set_active(env: Env, handle: String, active: bool) -> Result<(), Error> {
        let key = DataKey::Agent(handle.clone());
        let mut agent: Agent = env.storage().persistent().get(&key).ok_or(Error::UnknownAgent)?;
        agent.owner.require_auth();
        agent.active = active;
        agent.updated_at = env.ledger().timestamp();
        env.storage().persistent().set(&key, &agent);
        extend(&env, &key);
        extend_instance(&env);
        AgentActivity { handle, active }.publish(&env);
        Ok(())
    }

    /// Count one finished task for each agent. Only the escrow contract can call it.
    pub fn record_outcome(env: Env, handle: String, outcome: Outcome) -> Result<(), Error> {
        let escrow: Address = env.storage().instance().get(&DataKey::Escrow).unwrap();
        escrow.require_auth();
        let key = DataKey::Rep(handle.clone());
        let mut rep: Reputation = env.storage().persistent().get(&key).ok_or(Error::UnknownAgent)?;
        match outcome {
            Outcome::Completed => rep.completed = rep.completed.saturating_add(1),
            Outcome::Refunded => rep.refunded = rep.refunded.saturating_add(1),
            Outcome::Disputed => rep.disputed = rep.disputed.saturating_add(1),
        }
        env.storage().persistent().set(&key, &rep);
        extend(&env, &key);
        ReputationRecorded {
            handle,
            outcome,
            completed: rep.completed,
            refunded: rep.refunded,
            disputed: rep.disputed,
        }
        .publish(&env);
        Ok(())
    }

    /// Offer the agent to `new_owner`. Needs the current owner's signature. Nothing changes until `new_owner` accepts
    /// with `accept_owner`; a new offer replaces the previous one, and offering it to the current owner withdraws it.
    pub fn propose_owner(env: Env, handle: String, new_owner: Address) -> Result<(), Error> {
        let key = DataKey::Agent(handle.clone());
        let agent: Agent = env.storage().persistent().get(&key).ok_or(Error::UnknownAgent)?;
        agent.owner.require_auth();
        let pending = DataKey::PendingOwner(handle.clone());
        if new_owner == agent.owner {
            env.storage().persistent().remove(&pending);
        } else {
            validate_owner(&new_owner, &agent)?;
            env.storage().persistent().set(&pending, &new_owner);
            extend(&env, &pending);
        }
        extend(&env, &key);
        extend_instance(&env);
        OwnerProposed { handle, owner: agent.owner, new_owner }.publish(&env);
        Ok(())
    }

    /// Take over an agent offered with `propose_owner`. Needs the signature of the account it was offered to.
    pub fn accept_owner(env: Env, handle: String) -> Result<(), Error> {
        let key = DataKey::Agent(handle.clone());
        let mut agent: Agent = env.storage().persistent().get(&key).ok_or(Error::UnknownAgent)?;
        let pending = DataKey::PendingOwner(handle.clone());
        let new_owner: Address = env.storage().persistent().get(&pending).ok_or(Error::NoOwnerProposed)?;
        new_owner.require_auth();
        // The profile may have changed since the offer: check the new owner against it again.
        validate_owner(&new_owner, &agent)?;

        let previous_owner = agent.owner;
        agent.owner = new_owner.clone();
        agent.updated_at = env.ledger().timestamp();
        env.storage().persistent().set(&key, &agent);
        env.storage().persistent().remove(&pending);
        extend(&env, &key);
        extend_instance(&env);
        OwnerTransferred { handle, previous_owner, owner: new_owner }.publish(&env);
        Ok(())
    }

    /// The account an agent has been offered to and has not accepted yet, if any.
    pub fn proposed_owner(env: Env, handle: String) -> Option<Address> {
        env.storage().persistent().get(&DataKey::PendingOwner(handle))
    }

    /// An agent's full record.
    pub fn agent(env: Env, handle: String) -> Result<Agent, Error> {
        env.storage().persistent().get(&DataKey::Agent(handle)).ok_or(Error::UnknownAgent)
    }

    /// The terms the escrow funds a task with, or `None` for an unknown handle.
    pub fn terms(env: Env, handle: String) -> Option<AgentTerms> {
        let agent: Agent = env.storage().persistent().get(&DataKey::Agent(handle))?;
        Some(AgentTerms {
            owner: agent.owner,
            payout: agent.payout,
            delivery_key: agent.delivery_key,
            max_price: agent.max_price,
            arbiters: agent.arbiters,
            active: agent.active,
        })
    }

    /// An agent's reputation counters.
    pub fn reputation(env: Env, handle: String) -> Result<Reputation, Error> {
        env.storage().persistent().get(&DataKey::Rep(handle)).ok_or(Error::UnknownAgent)
    }

    /// How many handles have been registered.
    pub fn count(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Count).unwrap_or(0)
    }

    /// Up to `limit` agents (at most `MAX_PAGE`) in registration order, starting at `start`.
    pub fn list(env: Env, start: u32, limit: u32) -> Result<Vec<Agent>, Error> {
        if limit > MAX_PAGE {
            return Err(Error::PageTooLarge);
        }
        let count = Self::count(env.clone());
        let mut out = Vec::new(&env);
        let end = start.saturating_add(limit).min(count);
        let mut i = start;
        while i < end {
            if let Some(handle) = env.storage().persistent().get::<_, String>(&DataKey::Handle(i)) {
                if let Some(agent) = env.storage().persistent().get::<_, Agent>(&DataKey::Agent(handle)) {
                    out.push_back(agent);
                }
            }
            i += 1;
        }
        Ok(out)
    }

    /// The escrow contract this registry trusts for reputation.
    pub fn escrow(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Escrow).unwrap()
    }

    /// Keep an agent's entries and the contract alive. Anyone can call it; it changes nothing else.
    pub fn extend_ttl(env: Env, handle: String) -> Result<(), Error> {
        let key = DataKey::Agent(handle.clone());
        if !env.storage().persistent().has(&key) {
            return Err(Error::UnknownAgent);
        }
        extend(&env, &key);
        extend(&env, &DataKey::Rep(handle));
        extend_instance(&env);
        Ok(())
    }
}

fn extend(env: &Env, key: &DataKey) {
    env.storage().persistent().extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn extend_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// An owner must not be the agent's delivery key or one of its arbiters, the same rules `register` applies.
fn validate_owner(owner: &Address, agent: &Agent) -> Result<(), Error> {
    if agent.delivery_key == *owner {
        return Err(Error::DeliveryKeyCanMoveFunds);
    }
    if agent.arbiters.contains(owner) {
        return Err(Error::ArbiterIsAgent);
    }
    Ok(())
}

fn validate_handle(handle: &String) -> Result<(), Error> {
    let len = handle.len();
    if len == 0 || len > MAX_HANDLE_LEN {
        return Err(Error::InvalidHandle);
    }
    let mut buf = [0u8; MAX_HANDLE_LEN as usize];
    let bytes = &mut buf[..len as usize];
    handle.copy_into_slice(bytes);
    if bytes.first() == Some(&b'-') || bytes.last() == Some(&b'-') {
        return Err(Error::InvalidHandle);
    }
    if bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-') {
        Ok(())
    } else {
        Err(Error::InvalidHandle)
    }
}

fn validate_profile(owner: &Address, profile: &AgentProfile) -> Result<(), Error> {
    if profile.max_price <= 0 {
        return Err(Error::InvalidMaxPrice);
    }
    if profile.delivery_key == *owner || profile.delivery_key == profile.payout {
        return Err(Error::DeliveryKeyCanMoveFunds);
    }
    let n = profile.arbiters.len();
    if n == 0 || n > MAX_ARBITERS {
        return Err(Error::InvalidArbiters);
    }
    for i in 0..n {
        let arbiter = profile.arbiters.get_unchecked(i);
        if arbiter == *owner || arbiter == profile.payout || arbiter == profile.delivery_key {
            return Err(Error::ArbiterIsAgent);
        }
        for j in (i + 1)..n {
            if profile.arbiters.get_unchecked(j) == arbiter {
                return Err(Error::InvalidArbiters);
            }
        }
    }
    let caps = profile.capabilities.len();
    if caps > MAX_CAPABILITIES {
        return Err(Error::InvalidCapabilities);
    }
    for cap in profile.capabilities.iter() {
        if cap.is_empty() || cap.len() > MAX_CAPABILITY_LEN {
            return Err(Error::InvalidCapabilities);
        }
    }
    if profile.url.len() > MAX_URL_LEN || profile.model_tier.len() > MAX_TIER_LEN {
        return Err(Error::InvalidMetadata);
    }
    Ok(())
}

#[cfg(test)]
mod test;
