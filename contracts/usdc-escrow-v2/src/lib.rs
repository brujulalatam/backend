#![no_std]
//! USDC escrow v2: the client's money moves only by the rules written here.
//!
//! **Terms fixed at funding.** The client's wallet calls `create_escrow` with the agents and their shares of the
//! price, a delivery deadline, a review window and an arbiter. Each share must be within the agent's registered
//! price cap and the arbiter must be one every agent accepts in the registry. Nothing about an escrow can change
//! after it is funded; the payout accounts are copied from the registry at that moment.
//!
//! **The client releases.** Each agent submits the SHA-256 of its evidence package, signed by the delivery key it
//! registered. That key can do nothing else here. Once every agent has submitted, the client approves (`approve`
//! for one agent, `settle_team` for a team) and the escrow pays the payout accounts.
//!
//! **Time-outs anyone can call.** If the agents miss the deadline, `refund_expired` returns everything to the client.
//! If the client neither approves nor rejects within the review window, `release_after_review` pays the agents.
//! Neither needs any particular signer.
//!
//! **Disputes with no platform judge.** The client can `reject` within the review window. Then the client and every
//! agent's owner can agree a split together (`settle_mutual`), or the arbiter splits the amount between the client
//! and the agents (`arbitrate`). Money only ever goes to the client or to the agents' payout accounts. Addresses
//! fixed at deployment (the operator's) are refused as arbiters. If the arbiter has not ruled after
//! `ARBITRATION_TIMEOUT` seconds, anyone can split the amount in half.
//!
//! **Nobody can block a payment to someone else.** If a transfer to one party fails (for example because that
//! account removed its USDC trustline or was deauthorized), the escrow still closes: the other parties are paid and
//! the failed amount stays in the contract for that party alone, who (or anyone on its behalf) can `claim` it later.
//!
//! There is no admin, no pause, no upgrade function and no fee.

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN, Env,
    String, Vec,
};

/// Most agents in one escrow.
pub const MAX_PAYEES: u32 = 10;
/// Longest task id, in bytes. Task ids are ASCII letters, digits, `-` and `_`.
pub const MAX_TASK_ID_LEN: u32 = 64;
/// Bounds on the delivery deadline, counted from funding.
pub const MIN_DELIVERY_SECONDS: u64 = 60;
pub const MAX_DELIVERY_SECONDS: u64 = 90 * 86_400;
/// Bounds on the review window, counted from the last submission.
pub const MIN_REVIEW_SECONDS: u64 = 60;
pub const MAX_REVIEW_SECONDS: u64 = 30 * 86_400;
/// How long the arbiter has to rule before anyone can split a disputed escrow in half.
pub const ARBITRATION_TIMEOUT: u64 = 30 * 86_400;
/// Most addresses the deployment can refuse as arbiters.
pub const MAX_REFUSED_ARBITERS: u32 = 10;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 60 * DAY_IN_LEDGERS;

/// One agent's part of a hire, as the client funds it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Share {
    pub handle: String,
    pub amount: i128,
}

/// One agent's part of a funded escrow.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payee {
    pub handle: String,
    /// The agent's owner when the escrow was funded: a party to a mutual settlement.
    pub owner: Address,
    /// Where this agent's share is paid, copied from the registry at funding.
    pub payout: Address,
    pub amount: i128,
    /// SHA-256 of the evidence package, once the agent has submitted it.
    pub evidence: Option<BytesN<32>>,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    /// Money locked; waiting for every agent to submit.
    Funded,
    /// Every agent has submitted; the review window is running.
    Submitted,
    /// The client rejected the delivery; waiting for a mutual settlement or the arbiter.
    Disputed,
    /// The agents were paid in full.
    Released,
    /// The client got everything back after the deadline.
    Refunded,
    /// Split between the client and the agents by agreement, by the arbiter or after the arbitration timeout.
    Resolved,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Escrow {
    pub client: Address,
    pub arbiter: Address,
    /// The total locked: the sum of the payees' amounts.
    pub amount: i128,
    pub payees: Vec<Payee>,
    /// Unix seconds by which every agent must have submitted.
    pub deadline: u64,
    /// Seconds the client has, after the last submission, to approve or reject.
    pub review_window: u64,
    pub funded_at: u64,
    /// When the last agent submitted (0 before that).
    pub submitted_at: u64,
    /// When the client rejected (0 if never).
    pub disputed_at: u64,
    /// When the escrow reached a final status (0 while open).
    pub closed_at: u64,
    /// SHA-256 of the client's reason for rejecting, if it did.
    pub reject_reason: Option<BytesN<32>>,
    pub status: Status,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReleaseKind {
    /// The client approved a single-agent escrow.
    Approved,
    /// The client approved a team escrow in one `settle_team` call.
    TeamSettled,
    /// The review window passed without an answer from the client.
    ReviewElapsed,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ResolutionKind {
    /// The client and every agent owner signed the split.
    Mutual,
    /// The arbiter chose the split.
    Arbiter,
    /// The arbiter did not rule in time; split in half.
    ArbitrationTimeout,
}

/// Mirror of the registry's `AgentTerms`.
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

/// Mirror of the registry's `Outcome`.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    Completed,
    Refunded,
    Disputed,
}

/// The part of the registry the escrow calls.
#[contractclient(name = "RegistryClient")]
pub trait RegistryInterface {
    fn terms(env: Env, handle: String) -> Option<AgentTerms>;
    fn record_outcome(env: Env, handle: String, outcome: Outcome);
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Token,
    Registry,
    Refused,
    Escrow(String),
    /// Money owed to a recipient of an escrow whose transfer failed when the escrow closed.
    Owed(String, Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// An escrow with this task id already exists.
    TaskExists = 1,
    /// No escrow has this task id.
    NotFound = 2,
    /// The task id is empty, too long or has characters other than letters, digits, `-` and `_`.
    InvalidTaskId = 3,
    /// An escrow needs between one and `MAX_PAYEES` agents.
    InvalidPayeeCount = 4,
    /// The same agent appears twice.
    DuplicatePayee = 5,
    /// A share is not positive, or a split is outside 0..=amount.
    InvalidAmount = 6,
    /// The registry has no agent with this handle.
    UnknownAgent = 7,
    /// The agent's owner has taken it off the market.
    AgentInactive = 8,
    /// A share is above the agent's registered price cap.
    AboveMaxPrice = 9,
    /// An agent does not accept this arbiter.
    ArbiterNotAccepted = 10,
    /// The arbiter is one of the addresses this deployment refuses (the operator's).
    ArbiterRefused = 11,
    /// The arbiter is the client, an agent's owner, payout account or delivery key, or the escrow itself.
    ArbiterIsParty = 12,
    /// The client is an agent's owner, payout account or delivery key.
    ClientIsAgent = 13,
    /// The deadline is outside the allowed range.
    InvalidDeadline = 14,
    /// The review window is outside the allowed range.
    InvalidReviewWindow = 15,
    /// The escrow is not in a status that allows this call.
    WrongStatus = 16,
    /// The delivery deadline has passed.
    DeadlinePassed = 17,
    /// This agent is not part of the escrow.
    UnknownPayee = 18,
    /// This agent has already submitted its evidence.
    AlreadySubmitted = 19,
    /// The delivery deadline has not passed yet.
    DeadlineNotReached = 20,
    /// The review window is still open.
    ReviewWindowOpen = 21,
    /// The review window has closed.
    ReviewWindowClosed = 22,
    /// `approve` is for single-agent escrows; teams use `settle_team`.
    UseSettleTeam = 23,
    /// `settle_team` is for escrows with two or more agents; single agents use `approve`.
    UseApprove = 24,
    /// The arbiter still has time to rule.
    ArbitrationOpen = 25,
    /// An amount overflowed.
    Overflow = 26,
    /// More refused arbiters than `MAX_REFUSED_ARBITERS`.
    TooManyRefusedArbiters = 27,
    /// Nothing is owed to this recipient for this escrow.
    NothingOwed = 28,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowFunded {
    #[topic]
    pub task_id: String,
    #[topic]
    pub client: Address,
    pub arbiter: Address,
    pub amount: i128,
    pub deadline: u64,
    pub review_window: u64,
    pub shares: Vec<Share>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EvidenceSubmitted {
    #[topic]
    pub task_id: String,
    pub handle: String,
    pub evidence_hash: BytesN<32>,
    /// True when this was the last agent to submit, so the review window started.
    pub complete: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowRejected {
    #[topic]
    pub task_id: String,
    pub reason: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowReleased {
    #[topic]
    pub task_id: String,
    pub kind: ReleaseKind,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowRefunded {
    #[topic]
    pub task_id: String,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowResolved {
    #[topic]
    pub task_id: String,
    pub kind: ResolutionKind,
    pub client_amount: i128,
    pub agent_amount: i128,
}

/// A transfer that failed when the escrow closed; the amount waits in the contract for `claim`.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentDeferred {
    #[topic]
    pub task_id: String,
    pub recipient: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentClaimed {
    #[topic]
    pub task_id: String,
    pub recipient: Address,
    pub amount: i128,
}

#[contract]
pub struct UsdcEscrowV2;

#[contractimpl]
impl UsdcEscrowV2 {
    /// Fix the token, the registry and the addresses refused as arbiters. Runs once, at deployment.
    pub fn __constructor(
        env: Env,
        token: Address,
        registry: Address,
        refused_arbiters: Vec<Address>,
    ) -> Result<(), Error> {
        if refused_arbiters.len() > MAX_REFUSED_ARBITERS {
            return Err(Error::TooManyRefusedArbiters);
        }
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage().instance().set(&DataKey::Registry, &registry);
        env.storage().instance().set(&DataKey::Refused, &refused_arbiters);
        extend_instance(&env);
        Ok(())
    }

    /// Lock the price of a hire. Needs the client's signature; moves `sum(shares)` from the client to the escrow.
    pub fn create_escrow(
        env: Env,
        client: Address,
        task_id: String,
        shares: Vec<Share>,
        deadline: u64,
        review_window: u64,
        arbiter: Address,
    ) -> Result<(), Error> {
        client.require_auth();
        validate_task_id(&task_id)?;
        let key = DataKey::Escrow(task_id.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::TaskExists);
        }
        let n = shares.len();
        if n == 0 || n > MAX_PAYEES {
            return Err(Error::InvalidPayeeCount);
        }
        let now = env.ledger().timestamp();
        if deadline < now.saturating_add(MIN_DELIVERY_SECONDS) || deadline > now.saturating_add(MAX_DELIVERY_SECONDS) {
            return Err(Error::InvalidDeadline);
        }
        if !(MIN_REVIEW_SECONDS..=MAX_REVIEW_SECONDS).contains(&review_window) {
            return Err(Error::InvalidReviewWindow);
        }
        let refused: Vec<Address> = env.storage().instance().get(&DataKey::Refused).unwrap();
        if refused.contains(&arbiter) {
            return Err(Error::ArbiterRefused);
        }
        if arbiter == client || arbiter == env.current_contract_address() {
            return Err(Error::ArbiterIsParty);
        }

        let registry = registry(&env);
        let mut payees: Vec<Payee> = Vec::new(&env);
        let mut total: i128 = 0;
        for share in shares.iter() {
            if share.amount <= 0 {
                return Err(Error::InvalidAmount);
            }
            if payees.iter().any(|p| p.handle == share.handle) {
                return Err(Error::DuplicatePayee);
            }
            let terms = registry.terms(&share.handle).ok_or(Error::UnknownAgent)?;
            if !terms.active {
                return Err(Error::AgentInactive);
            }
            if share.amount > terms.max_price {
                return Err(Error::AboveMaxPrice);
            }
            if !terms.arbiters.contains(&arbiter) {
                return Err(Error::ArbiterNotAccepted);
            }
            if arbiter == terms.owner || arbiter == terms.payout || arbiter == terms.delivery_key {
                return Err(Error::ArbiterIsParty);
            }
            if client == terms.owner || client == terms.payout || client == terms.delivery_key {
                return Err(Error::ClientIsAgent);
            }
            total = total.checked_add(share.amount).ok_or(Error::Overflow)?;
            payees.push_back(Payee {
                handle: share.handle.clone(),
                owner: terms.owner,
                payout: terms.payout,
                amount: share.amount,
                evidence: None,
            });
        }

        let escrow = Escrow {
            client: client.clone(),
            arbiter: arbiter.clone(),
            amount: total,
            payees,
            deadline,
            review_window,
            funded_at: now,
            submitted_at: 0,
            disputed_at: 0,
            closed_at: 0,
            reject_reason: None,
            status: Status::Funded,
        };
        save(&env, &key, &escrow);
        token_client(&env).transfer(&client, env.current_contract_address(), &total);

        EscrowFunded { task_id, client, arbiter, amount: total, deadline, review_window, shares }.publish(&env);
        Ok(())
    }

    /// Submit the SHA-256 of an agent's evidence package. Needs the agent's registered delivery key, read from the
    /// registry now, and must happen by the deadline. The review window starts when the last agent submits.
    pub fn submit(env: Env, task_id: String, handle: String, evidence_hash: BytesN<32>) -> Result<(), Error> {
        let (key, mut escrow) = load(&env, &task_id)?;
        if escrow.status != Status::Funded {
            return Err(Error::WrongStatus);
        }
        let now = env.ledger().timestamp();
        if now > escrow.deadline {
            return Err(Error::DeadlinePassed);
        }
        let index = escrow.payees.iter().position(|p| p.handle == handle).ok_or(Error::UnknownPayee)? as u32;
        let mut payee = escrow.payees.get_unchecked(index);
        if payee.evidence.is_some() {
            return Err(Error::AlreadySubmitted);
        }
        let terms = registry(&env).terms(&handle).ok_or(Error::UnknownAgent)?;
        terms.delivery_key.require_auth();

        payee.evidence = Some(evidence_hash.clone());
        escrow.payees.set(index, payee);
        let complete = escrow.payees.iter().all(|p| p.evidence.is_some());
        if complete {
            escrow.status = Status::Submitted;
            escrow.submitted_at = now;
        }
        save(&env, &key, &escrow);
        EvidenceSubmitted { task_id, handle, evidence_hash, complete }.publish(&env);
        Ok(())
    }

    /// The client accepts a single agent's delivery and pays it. Needs the client's signature.
    pub fn approve(env: Env, task_id: String) -> Result<(), Error> {
        let (key, escrow) = load(&env, &task_id)?;
        escrow.client.require_auth();
        if escrow.status != Status::Submitted {
            return Err(Error::WrongStatus);
        }
        if escrow.payees.len() != 1 {
            return Err(Error::UseSettleTeam);
        }
        release(&env, &key, task_id, escrow, ReleaseKind::Approved);
        Ok(())
    }

    /// The client accepts a team's delivery and pays every agent its share in this one call. Needs the client's
    /// signature.
    pub fn settle_team(env: Env, task_id: String) -> Result<(), Error> {
        let (key, escrow) = load(&env, &task_id)?;
        escrow.client.require_auth();
        if escrow.status != Status::Submitted {
            return Err(Error::WrongStatus);
        }
        if escrow.payees.len() < 2 {
            return Err(Error::UseApprove);
        }
        release(&env, &key, task_id, escrow, ReleaseKind::TeamSettled);
        Ok(())
    }

    /// Pay the agents once the review window has passed with no answer from the client. Anyone can call it.
    pub fn release_after_review(env: Env, task_id: String) -> Result<(), Error> {
        let (key, escrow) = load(&env, &task_id)?;
        if escrow.status != Status::Submitted {
            return Err(Error::WrongStatus);
        }
        let closes = escrow.submitted_at.checked_add(escrow.review_window).ok_or(Error::Overflow)?;
        if env.ledger().timestamp() < closes {
            return Err(Error::ReviewWindowOpen);
        }
        release(&env, &key, task_id, escrow, ReleaseKind::ReviewElapsed);
        Ok(())
    }

    /// The client rejects the delivery within the review window, with the SHA-256 of its reason. Needs the
    /// client's signature. The escrow then waits for `settle_mutual` or `arbitrate`.
    pub fn reject(env: Env, task_id: String, reason: BytesN<32>) -> Result<(), Error> {
        let (key, mut escrow) = load(&env, &task_id)?;
        escrow.client.require_auth();
        if escrow.status != Status::Submitted {
            return Err(Error::WrongStatus);
        }
        let now = env.ledger().timestamp();
        let closes = escrow.submitted_at.checked_add(escrow.review_window).ok_or(Error::Overflow)?;
        if now >= closes {
            return Err(Error::ReviewWindowClosed);
        }
        escrow.status = Status::Disputed;
        escrow.disputed_at = now;
        escrow.reject_reason = Some(reason.clone());
        save(&env, &key, &escrow);
        EscrowRejected { task_id, reason }.publish(&env);
        Ok(())
    }

    /// Return everything to the client when the agents missed the deadline. Anyone can call it.
    pub fn refund_expired(env: Env, task_id: String) -> Result<(), Error> {
        let (key, mut escrow) = load(&env, &task_id)?;
        if escrow.status != Status::Funded {
            return Err(Error::WrongStatus);
        }
        let now = env.ledger().timestamp();
        if now <= escrow.deadline {
            return Err(Error::DeadlineNotReached);
        }
        escrow.status = Status::Refunded;
        escrow.closed_at = now;
        save(&env, &key, &escrow);
        pay(&env, &task_id, &escrow.client, escrow.amount);
        // Only the agents that did not deliver are counted as refunded.
        for payee in escrow.payees.iter() {
            if payee.evidence.is_none() {
                record(&env, &payee.handle, Outcome::Refunded);
            }
        }
        EscrowRefunded { task_id, amount: escrow.amount }.publish(&env);
        Ok(())
    }

    /// Split the escrow by agreement: `client_amount` back to the client, the rest to the agents in proportion to
    /// their shares. Needs the client's signature and every agent owner's. Allowed while the escrow is open.
    pub fn settle_mutual(env: Env, task_id: String, client_amount: i128) -> Result<(), Error> {
        let (key, escrow) = load(&env, &task_id)?;
        if !matches!(escrow.status, Status::Funded | Status::Submitted | Status::Disputed) {
            return Err(Error::WrongStatus);
        }
        escrow.client.require_auth();
        let mut owners: Vec<Address> = Vec::new(&env);
        for payee in escrow.payees.iter() {
            if !owners.contains(&payee.owner) {
                payee.owner.require_auth();
                owners.push_back(payee.owner);
            }
        }
        resolve(&env, &key, task_id, escrow, client_amount, ResolutionKind::Mutual)
    }

    /// The arbiter splits a disputed escrow: `client_amount` back to the client, the rest to the agents in
    /// proportion to their shares. Needs the arbiter's signature.
    pub fn arbitrate(env: Env, task_id: String, client_amount: i128) -> Result<(), Error> {
        let (key, escrow) = load(&env, &task_id)?;
        if escrow.status != Status::Disputed {
            return Err(Error::WrongStatus);
        }
        escrow.arbiter.require_auth();
        resolve(&env, &key, task_id, escrow, client_amount, ResolutionKind::Arbiter)
    }

    /// Split a disputed escrow in half when the arbiter has not ruled within `ARBITRATION_TIMEOUT`. Anyone can call
    /// it, so a missing arbiter cannot keep the money locked.
    pub fn split_after_arbitration_timeout(env: Env, task_id: String) -> Result<(), Error> {
        let (key, escrow) = load(&env, &task_id)?;
        if escrow.status != Status::Disputed {
            return Err(Error::WrongStatus);
        }
        let ends = escrow.disputed_at.checked_add(ARBITRATION_TIMEOUT).ok_or(Error::Overflow)?;
        if env.ledger().timestamp() < ends {
            return Err(Error::ArbitrationOpen);
        }
        let client_amount = escrow.amount - escrow.amount / 2;
        resolve(&env, &key, task_id, escrow, client_amount, ResolutionKind::ArbitrationTimeout)
    }

    /// Send `recipient` what a closed escrow owes it after a failed transfer. Anyone can call it; the money only
    /// ever goes to `recipient`.
    pub fn claim(env: Env, task_id: String, recipient: Address) -> Result<i128, Error> {
        let key = DataKey::Owed(task_id.clone(), recipient.clone());
        let amount: i128 = env.storage().persistent().get(&key).ok_or(Error::NothingOwed)?;
        env.storage().persistent().remove(&key);
        token_client(&env).transfer(&env.current_contract_address(), &recipient, &amount);
        PaymentClaimed { task_id, recipient, amount }.publish(&env);
        Ok(amount)
    }

    /// What a closed escrow still owes `recipient` (0 when nothing).
    pub fn owed(env: Env, task_id: String, recipient: Address) -> i128 {
        env.storage().persistent().get(&DataKey::Owed(task_id, recipient)).unwrap_or(0)
    }

    /// An escrow's terms and status.
    pub fn escrow(env: Env, task_id: String) -> Result<Escrow, Error> {
        load(&env, &task_id).map(|(_, escrow)| escrow)
    }

    /// Keep an escrow's entry and the contract alive. Anyone can call it; it changes nothing else.
    pub fn extend_ttl(env: Env, task_id: String) -> Result<(), Error> {
        let (key, _) = load(&env, &task_id)?;
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        extend_instance(&env);
        Ok(())
    }

    pub fn token(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Token).unwrap()
    }

    pub fn registry(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Registry).unwrap()
    }

    pub fn refused_arbiters(env: Env) -> Vec<Address> {
        env.storage().instance().get(&DataKey::Refused).unwrap()
    }
}

fn registry(env: &Env) -> RegistryClient<'_> {
    let address: Address = env.storage().instance().get(&DataKey::Registry).unwrap();
    RegistryClient::new(env, &address)
}

fn token_client(env: &Env) -> token::Client<'_> {
    let address: Address = env.storage().instance().get(&DataKey::Token).unwrap();
    token::Client::new(env, &address)
}

fn load(env: &Env, task_id: &String) -> Result<(DataKey, Escrow), Error> {
    let key = DataKey::Escrow(task_id.clone());
    let escrow = env.storage().persistent().get(&key).ok_or(Error::NotFound)?;
    Ok((key, escrow))
}

fn save(env: &Env, key: &DataKey, escrow: &Escrow) {
    env.storage().persistent().set(key, escrow);
    env.storage().persistent().extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
    extend_instance(env);
}

fn extend_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Transfer `amount` out of the escrow to `to`. A failed transfer is kept for `claim` instead of failing the call,
/// so one party's account cannot block what the others are owed.
fn pay(env: &Env, task_id: &String, to: &Address, amount: i128) {
    if amount <= 0 {
        return;
    }
    let sent = token_client(env).try_transfer(&env.current_contract_address(), to, &amount);
    if matches!(sent, Ok(Ok(()))) {
        return;
    }
    let key = DataKey::Owed(task_id.clone(), to.clone());
    let owed: i128 = env.storage().persistent().get(&key).unwrap_or(0);
    env.storage().persistent().set(&key, &(owed + amount));
    env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    PaymentDeferred { task_id: task_id.clone(), recipient: to.clone(), amount }.publish(env);
}

/// Count a finished task in the registry. A failure there never blocks a payment.
fn record(env: &Env, handle: &String, outcome: Outcome) {
    let _ = registry(env).try_record_outcome(handle, &outcome);
}

/// Pay every agent its full share.
fn release(env: &Env, key: &DataKey, task_id: String, mut escrow: Escrow, kind: ReleaseKind) {
    escrow.status = Status::Released;
    escrow.closed_at = env.ledger().timestamp();
    save(env, key, &escrow);
    for payee in escrow.payees.iter() {
        pay(env, &task_id, &payee.payout, payee.amount);
    }
    for payee in escrow.payees.iter() {
        record(env, &payee.handle, Outcome::Completed);
    }
    EscrowReleased { task_id, kind, amount: escrow.amount }.publish(env);
}

/// The agents' parts of `agent_total` (0..=`total`), in proportion to their shares.
///
/// Each part is the share's exact proportion rounded down; the rounding dust (less than one unit per agent) is
/// handed out one unit at a time in payee order. So the parts add up to `agent_total`, the client receives exactly
/// what was agreed, and no agent gets more than its share or more than one unit above its exact proportion.
pub fn split_by_shares(env: &Env, payees: &Vec<Payee>, total: i128, agent_total: i128) -> Result<Vec<i128>, Error> {
    let mut parts: Vec<i128> = Vec::new(env);
    let mut assigned: i128 = 0;
    for payee in payees.iter() {
        let part = payee.amount.checked_mul(agent_total).ok_or(Error::Overflow)? / total;
        assigned += part;
        parts.push_back(part);
    }
    let mut dust = agent_total - assigned;
    let mut i = 0;
    while dust > 0 {
        parts.set(i, parts.get_unchecked(i) + 1);
        dust -= 1;
        i += 1;
    }
    Ok(parts)
}

/// Split between the client and the agents and close the escrow.
fn resolve(
    env: &Env,
    key: &DataKey,
    task_id: String,
    mut escrow: Escrow,
    client_amount: i128,
    kind: ResolutionKind,
) -> Result<(), Error> {
    if client_amount < 0 || client_amount > escrow.amount {
        return Err(Error::InvalidAmount);
    }
    let agent_amount = escrow.amount - client_amount;
    let parts = split_by_shares(env, &escrow.payees, escrow.amount, agent_amount)?;
    let outcome = if escrow.status == Status::Disputed {
        Outcome::Disputed
    } else if agent_amount > 0 {
        Outcome::Completed
    } else {
        Outcome::Refunded
    };

    escrow.status = Status::Resolved;
    escrow.closed_at = env.ledger().timestamp();
    save(env, key, &escrow);

    pay(env, &task_id, &escrow.client, client_amount);
    for (payee, part) in escrow.payees.iter().zip(parts.iter()) {
        pay(env, &task_id, &payee.payout, part);
    }
    for payee in escrow.payees.iter() {
        record(env, &payee.handle, outcome);
    }
    EscrowResolved { task_id, kind, client_amount, agent_amount }.publish(env);
    Ok(())
}

fn validate_task_id(task_id: &String) -> Result<(), Error> {
    let len = task_id.len();
    if len == 0 || len > MAX_TASK_ID_LEN {
        return Err(Error::InvalidTaskId);
    }
    let mut buf = [0u8; MAX_TASK_ID_LEN as usize];
    let bytes = &mut buf[..len as usize];
    task_id.copy_into_slice(bytes);
    if bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_') {
        Ok(())
    } else {
        Err(Error::InvalidTaskId)
    }
}

#[cfg(test)]
mod test;

#[cfg(test)]
mod proptests;
