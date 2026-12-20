extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{
        Address as _, AuthorizedFunction, AuthorizedInvocation, EnvTestConfig, Events as _, IssuerFlags, Ledger as _,
        MockAuth, MockAuthInvoke,
    },
    token::{StellarAssetClient, TokenClient},
    vec, BytesN, Env, Event as _, IntoVal, String, Symbol,
};
use tool_registry_v2::{AgentProfile, Reputation, ToolRegistryV2, ToolRegistryV2Client};

pub const START: u64 = 1_000_000;
pub const MAX_PRICE: i128 = 50_000_000;
pub const CLIENT_FUNDS: i128 = 1_000_000_000;

pub struct Agent {
    pub handle: String,
    pub owner: Address,
    pub payout: Address,
    pub delivery_key: Address,
}

pub struct World {
    pub env: Env,
    pub escrow_id: Address,
    pub registry_id: Address,
    pub token_id: Address,
    pub client: Address,
    pub arbiter: Address,
    pub other_arbiter: Address,
    pub operator: Address,
    pub agents: std::vec::Vec<Agent>,
}

impl World {
    pub fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
        env.ledger().with_mut(|l| {
            l.timestamp = START;
            l.protocol_version = 23;
            l.min_persistent_entry_ttl = 4_096;
            l.max_entry_ttl = 6_312_000;
        });
        env.mock_all_auths();

        let issuer = Address::generate(&env);
        let asset = env.register_stellar_asset_contract_v2(issuer);
        let token_id = asset.address();
        asset.issuer().set_flag(IssuerFlags::RevocableFlag);
        let operator = Address::generate(&env);
        let escrow_id = Address::generate(&env);
        let registry_id = env.register(ToolRegistryV2, (escrow_id.clone(),));
        env.register_at(
            &escrow_id,
            UsdcEscrowV2,
            (token_id.clone(), registry_id.clone(), vec![&env, operator.clone()]),
        );

        let client = Address::generate(&env);
        StellarAssetClient::new(&env, &token_id).mint(&client, &CLIENT_FUNDS);
        let arbiter = Address::generate(&env);
        let other_arbiter = Address::generate(&env);

        let mut world = World {
            env,
            escrow_id,
            registry_id,
            token_id,
            client,
            arbiter,
            other_arbiter,
            operator,
            agents: std::vec::Vec::new(),
        };
        for name in ["alpha", "beta", "gamma", "delta"] {
            world.add_agent(name);
        }
        world
    }

    pub fn add_agent(&mut self, name: &str) {
        let env = &self.env;
        let agent = Agent {
            handle: String::from_str(env, name),
            owner: Address::generate(env),
            payout: Address::generate(env),
            delivery_key: Address::generate(env),
        };
        let profile = AgentProfile {
            payout: agent.payout.clone(),
            delivery_key: agent.delivery_key.clone(),
            max_price: MAX_PRICE,
            arbiters: vec![env, self.arbiter.clone(), self.other_arbiter.clone()],
            url: String::from_str(env, "https://agents.example.com"),
            capabilities: vec![env, String::from_str(env, "research")],
            model_tier: String::from_str(env, "SONNET"),
            max_tokens: 4096,
        };
        self.registry().register(&agent.owner, &agent.handle, &profile);
        self.agents.push(agent);
    }

    pub fn escrow(&self) -> UsdcEscrowV2Client<'_> {
        UsdcEscrowV2Client::new(&self.env, &self.escrow_id)
    }

    pub fn registry(&self) -> ToolRegistryV2Client<'_> {
        ToolRegistryV2Client::new(&self.env, &self.registry_id)
    }

    pub fn token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.token_id)
    }

    pub fn s(&self, text: &str) -> String {
        String::from_str(&self.env, text)
    }

    pub fn hash(&self, byte: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[byte; 32])
    }

    pub fn shares(&self, amounts: &[i128]) -> Vec<Share> {
        let mut out = Vec::new(&self.env);
        for (i, amount) in amounts.iter().enumerate() {
            out.push_back(Share { handle: self.agents[i].handle.clone(), amount: *amount });
        }
        out
    }

    /// Fund `task` with one share per amount (agents in order), deadline in 1 hour, review window of 1 day.
    pub fn fund(&self, task: &str, amounts: &[i128]) {
        self.escrow().create_escrow(
            &self.client,
            &self.s(task),
            &self.shares(amounts),
            &(START + 3_600),
            &86_400,
            &self.arbiter,
        );
    }

    pub fn submit_all(&self, task: &str, count: usize) {
        for i in 0..count {
            self.escrow().submit(&self.s(task), &self.agents[i].handle, &self.hash(i as u8 + 1));
        }
    }

    pub fn advance(&self, seconds: u64) {
        self.env.ledger().with_mut(|l| l.timestamp += seconds);
    }

    pub fn balance(&self, who: &Address) -> i128 {
        self.token().balance(who)
    }

    pub fn status(&self, task: &str) -> Status {
        self.escrow().escrow(&self.s(task)).status
    }

    pub fn rep(&self, i: usize) -> Reputation {
        self.registry().reputation(&self.agents[i].handle)
    }

    pub fn only_auth(&self, address: &Address, function: &str, args: soroban_sdk::Vec<soroban_sdk::Val>) {
        self.env.mock_auths(&[MockAuth {
            address,
            invoke: &MockAuthInvoke { contract: &self.escrow_id, fn_name: function, args, sub_invokes: &[] },
        }]);
    }
}

// --- Funding -------------------------------------------------------------------------------------------------------

#[test]
fn the_client_funds_an_escrow_with_terms_fixed_at_funding() {
    let w = World::new();
    w.fund("task-1", &[10_000_000]);

    assert_eq!(w.balance(&w.client), CLIENT_FUNDS - 10_000_000);
    assert_eq!(w.balance(&w.escrow_id), 10_000_000);
    let escrow = w.escrow().escrow(&w.s("task-1"));
    assert_eq!(escrow.client, w.client);
    assert_eq!(escrow.arbiter, w.arbiter);
    assert_eq!(escrow.amount, 10_000_000);
    assert_eq!(escrow.deadline, START + 3_600);
    assert_eq!(escrow.review_window, 86_400);
    assert_eq!(escrow.funded_at, START);
    assert_eq!(escrow.status, Status::Funded);
    let payee = escrow.payees.get_unchecked(0);
    assert_eq!(payee.handle, w.agents[0].handle);
    assert_eq!(payee.owner, w.agents[0].owner);
    assert_eq!(payee.payout, w.agents[0].payout);
    assert_eq!(payee.evidence, None);
}

#[test]
fn funding_needs_only_the_client_signature() {
    let w = World::new();
    let shares = w.shares(&[10_000_000]);
    let args = (w.client.clone(), w.s("task-1"), shares.clone(), START + 3_600, 86_400u64, w.arbiter.clone());
    w.escrow().create_escrow(&args.0, &args.1, &args.2, &args.3, &args.4, &args.5);
    assert_eq!(
        w.env.auths(),
        std::vec![(
            w.client.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    w.escrow_id.clone(),
                    Symbol::new(&w.env, "create_escrow"),
                    args.clone().into_val(&w.env),
                )),
                sub_invocations: std::vec![AuthorizedInvocation {
                    function: AuthorizedFunction::Contract((
                        w.token_id.clone(),
                        Symbol::new(&w.env, "transfer"),
                        (w.client.clone(), w.escrow_id.clone(), 10_000_000i128).into_val(&w.env),
                    )),
                    sub_invocations: std::vec![],
                }],
            }
        )]
    );
}

#[test]
fn funding_publishes_the_terms() {
    let w = World::new();
    w.fund("task-1", &[10_000_000, 5_000_000]);
    let expected = EscrowFunded {
        task_id: w.s("task-1"),
        client: w.client.clone(),
        arbiter: w.arbiter.clone(),
        amount: 15_000_000,
        deadline: START + 3_600,
        review_window: 86_400,
        shares: w.shares(&[10_000_000, 5_000_000]),
    };
    let events = w.env.events().all();
    let last = events.get_unchecked(events.len() - 1);
    assert_eq!(vec![&w.env, last], vec![&w.env, (w.escrow_id.clone(), expected.topics(&w.env), expected.data(&w.env))]);
}

#[test]
fn the_price_cannot_exceed_the_registered_maximum() {
    let w = World::new();
    let result = w.escrow().try_create_escrow(
        &w.client,
        &w.s("task-1"),
        &w.shares(&[MAX_PRICE + 1]),
        &(START + 3_600),
        &86_400,
        &w.arbiter,
    );
    assert_eq!(result, Err(Ok(Error::AboveMaxPrice)));
    assert_eq!(w.balance(&w.client), CLIENT_FUNDS);
}

#[test]
fn the_operator_is_refused_as_arbiter() {
    let w = World::new();
    let result = w.escrow().try_create_escrow(
        &w.client,
        &w.s("task-1"),
        &w.shares(&[1_000_000]),
        &(START + 3_600),
        &86_400,
        &w.operator,
    );
    assert_eq!(result, Err(Ok(Error::ArbiterRefused)));
    assert_eq!(w.escrow().refused_arbiters(), vec![&w.env, w.operator.clone()]);
}

#[test]
fn the_arbiter_must_be_accepted_by_every_agent() {
    let w = World::new();
    let stranger = Address::generate(&w.env);
    let result = w.escrow().try_create_escrow(
        &w.client,
        &w.s("task-1"),
        &w.shares(&[1_000_000]),
        &(START + 3_600),
        &86_400,
        &stranger,
    );
    assert_eq!(result, Err(Ok(Error::ArbiterNotAccepted)));
}

#[test]
fn the_client_cannot_be_its_own_arbiter_or_its_own_agent() {
    let w = World::new();
    let as_arbiter = w.escrow().try_create_escrow(
        &w.client,
        &w.s("task-1"),
        &w.shares(&[1_000_000]),
        &(START + 3_600),
        &86_400,
        &w.client,
    );
    assert_eq!(as_arbiter, Err(Ok(Error::ArbiterIsParty)));

    let token = StellarAssetClient::new(&w.env, &w.token_id);
    for who in [w.agents[0].owner.clone(), w.agents[0].payout.clone(), w.agents[0].delivery_key.clone()] {
        token.mint(&who, &10_000_000);
        let result = w.escrow().try_create_escrow(
            &who,
            &w.s("self-hire"),
            &w.shares(&[1_000_000]),
            &(START + 3_600),
            &86_400,
            &w.arbiter,
        );
        assert_eq!(result, Err(Ok(Error::ClientIsAgent)));
    }
}

#[test]
fn funding_validates_the_terms() {
    let w = World::new();
    let try_fund = |task: &str, shares: Vec<Share>, deadline: u64, review: u64| {
        w.escrow().try_create_escrow(&w.client, &w.s(task), &shares, &deadline, &review, &w.arbiter)
    };
    let ok_deadline = START + 3_600;
    assert_eq!(try_fund("t", w.shares(&[]), ok_deadline, 86_400), Err(Ok(Error::InvalidPayeeCount)));
    assert_eq!(try_fund("t", w.shares(&[0]), ok_deadline, 86_400), Err(Ok(Error::InvalidAmount)));
    assert_eq!(try_fund("t", w.shares(&[-5]), ok_deadline, 86_400), Err(Ok(Error::InvalidAmount)));
    let mut twice = w.shares(&[1_000]);
    twice.push_back(Share { handle: w.agents[0].handle.clone(), amount: 1_000 });
    assert_eq!(try_fund("t", twice, ok_deadline, 86_400), Err(Ok(Error::DuplicatePayee)));
    let unknown = vec![&w.env, Share { handle: w.s("nobody"), amount: 1_000 }];
    assert_eq!(try_fund("t", unknown, ok_deadline, 86_400), Err(Ok(Error::UnknownAgent)));
    assert_eq!(
        try_fund("t", w.shares(&[1_000]), START + MIN_DELIVERY_SECONDS - 1, 86_400),
        Err(Ok(Error::InvalidDeadline))
    );
    assert_eq!(
        try_fund("t", w.shares(&[1_000]), START + MAX_DELIVERY_SECONDS + 1, 86_400),
        Err(Ok(Error::InvalidDeadline))
    );
    assert_eq!(
        try_fund("t", w.shares(&[1_000]), ok_deadline, MIN_REVIEW_SECONDS - 1),
        Err(Ok(Error::InvalidReviewWindow))
    );
    assert_eq!(
        try_fund("t", w.shares(&[1_000]), ok_deadline, MAX_REVIEW_SECONDS + 1),
        Err(Ok(Error::InvalidReviewWindow))
    );
    assert_eq!(try_fund("", w.shares(&[1_000]), ok_deadline, 86_400), Err(Ok(Error::InvalidTaskId)));
    assert_eq!(try_fund("bad id", w.shares(&[1_000]), ok_deadline, 86_400), Err(Ok(Error::InvalidTaskId)));
    let long = "a".repeat(MAX_TASK_ID_LEN as usize + 1);
    assert_eq!(try_fund(&long, w.shares(&[1_000]), ok_deadline, 86_400), Err(Ok(Error::InvalidTaskId)));

    assert!(try_fund("t", w.shares(&[1_000]), ok_deadline, 86_400).is_ok());
    assert_eq!(try_fund("t", w.shares(&[1_000]), ok_deadline, 86_400), Err(Ok(Error::TaskExists)));
    assert_eq!(w.balance(&w.escrow_id), 1_000);
}

#[test]
fn an_inactive_agent_cannot_be_hired() {
    let w = World::new();
    w.registry().set_active(&w.agents[0].handle, &false);
    let result = w.escrow().try_create_escrow(
        &w.client,
        &w.s("task-1"),
        &w.shares(&[1_000]),
        &(START + 3_600),
        &86_400,
        &w.arbiter,
    );
    assert_eq!(result, Err(Ok(Error::AgentInactive)));
}

// --- Submission ----------------------------------------------------------------------------------------------------

#[test]
fn only_the_registered_delivery_key_submits() {
    let w = World::new();
    w.fund("task-1", &[1_000_000]);
    let task = w.s("task-1");
    let handle = w.agents[0].handle.clone();
    let hash = w.hash(7);
    let args: Vec<soroban_sdk::Val> = (task.clone(), handle.clone(), hash.clone()).into_val(&w.env);

    for wrong in
        [w.agents[0].owner.clone(), w.agents[0].payout.clone(), w.client.clone(), w.agents[1].delivery_key.clone()]
    {
        w.only_auth(&wrong, "submit", args.clone());
        assert!(w.escrow().try_submit(&task, &handle, &hash).is_err());
    }
    assert_eq!(w.status("task-1"), Status::Funded);

    w.only_auth(&w.agents[0].delivery_key, "submit", args);
    w.escrow().submit(&task, &handle, &hash);
    let escrow = w.escrow().escrow(&task);
    assert_eq!(escrow.status, Status::Submitted);
    assert_eq!(escrow.submitted_at, START);
    assert_eq!(escrow.payees.get_unchecked(0).evidence, Some(hash));
}

#[test]
fn a_rotated_delivery_key_takes_effect_at_once() {
    let w = World::new();
    w.fund("task-1", &[1_000_000]);
    let new_key = Address::generate(&w.env);
    let agent = w.registry().agent(&w.agents[0].handle);
    w.registry().update(
        &agent.handle,
        &AgentProfile {
            payout: agent.payout.clone(),
            delivery_key: new_key.clone(),
            max_price: agent.max_price,
            arbiters: agent.arbiters.clone(),
            url: agent.url.clone(),
            capabilities: agent.capabilities.clone(),
            model_tier: agent.model_tier.clone(),
            max_tokens: agent.max_tokens,
        },
    );
    let task = w.s("task-1");
    let hash = w.hash(1);
    let args: Vec<soroban_sdk::Val> = (task.clone(), agent.handle.clone(), hash.clone()).into_val(&w.env);
    w.only_auth(&w.agents[0].delivery_key, "submit", args.clone());
    assert!(w.escrow().try_submit(&task, &agent.handle, &hash).is_err());
    w.only_auth(&new_key, "submit", args);
    w.escrow().submit(&task, &agent.handle, &hash);
    assert_eq!(w.status("task-1"), Status::Submitted);
}

#[test]
fn submission_rules() {
    let w = World::new();
    w.fund("task-1", &[1_000_000, 2_000_000]);
    let task = w.s("task-1");
    assert_eq!(w.escrow().try_submit(&task, &w.s("gamma"), &w.hash(1)), Err(Ok(Error::UnknownPayee)));
    w.escrow().submit(&task, &w.agents[0].handle, &w.hash(1));
    assert_eq!(w.status("task-1"), Status::Funded, "the review window waits for every agent");
    assert_eq!(w.escrow().try_submit(&task, &w.agents[0].handle, &w.hash(2)), Err(Ok(Error::AlreadySubmitted)));
    w.advance(3_601);
    assert_eq!(w.escrow().try_submit(&task, &w.agents[1].handle, &w.hash(2)), Err(Ok(Error::DeadlinePassed)));
    assert_eq!(w.escrow().try_submit(&w.s("missing"), &w.agents[0].handle, &w.hash(1)), Err(Ok(Error::NotFound)));
}

// --- Client approval -----------------------------------------------------------------------------------------------

#[test]
fn the_client_approval_pays_the_payout_account() {
    let w = World::new();
    w.fund("task-1", &[10_000_000]);
    w.submit_all("task-1", 1);
    let task = w.s("task-1");

    for wrong in [w.agents[0].owner.clone(), w.arbiter.clone(), w.operator.clone()] {
        w.only_auth(&wrong, "approve", (task.clone(),).into_val(&w.env));
        assert!(w.escrow().try_approve(&task).is_err());
    }

    w.env.mock_all_auths();
    w.escrow().approve(&task);
    assert_eq!(w.env.auths()[0].0, w.client);
    assert_eq!(w.balance(&w.agents[0].payout), 10_000_000);
    assert_eq!(w.balance(&w.agents[0].owner), 0);
    assert_eq!(w.balance(&w.escrow_id), 0);
    assert_eq!(w.status("task-1"), Status::Released);
    assert_eq!(w.rep(0), Reputation { completed: 1, refunded: 0, disputed: 0 });
    assert_eq!(w.escrow().try_approve(&task), Err(Ok(Error::WrongStatus)));
}

#[test]
fn approval_waits_for_the_delivery() {
    let w = World::new();
    w.fund("task-1", &[1_000_000]);
    assert_eq!(w.escrow().try_approve(&w.s("task-1")), Err(Ok(Error::WrongStatus)));
}

#[test]
fn the_payout_account_is_fixed_at_funding() {
    let w = World::new();
    w.fund("task-1", &[10_000_000]);
    let agent = w.registry().agent(&w.agents[0].handle);
    let new_payout = Address::generate(&w.env);
    w.registry().update(
        &agent.handle,
        &AgentProfile {
            payout: new_payout.clone(),
            delivery_key: agent.delivery_key.clone(),
            max_price: 1,
            arbiters: agent.arbiters.clone(),
            url: agent.url.clone(),
            capabilities: agent.capabilities.clone(),
            model_tier: agent.model_tier.clone(),
            max_tokens: agent.max_tokens,
        },
    );
    w.submit_all("task-1", 1);
    w.escrow().approve(&w.s("task-1"));
    assert_eq!(w.balance(&w.agents[0].payout), 10_000_000);
    assert_eq!(w.balance(&new_payout), 0);
}

#[test]
fn settle_team_pays_every_agent_its_share_in_one_call() {
    let w = World::new();
    w.fund("team-1", &[10_000_000, 7_000_000, 3_000_000]);
    w.submit_all("team-1", 3);
    let task = w.s("team-1");
    assert_eq!(w.escrow().try_approve(&task), Err(Ok(Error::UseSettleTeam)));

    w.escrow().settle_team(&task);
    let events = w.env.events().all();
    assert_eq!(w.env.auths()[0].0, w.client);
    assert_eq!(w.balance(&w.agents[0].payout), 10_000_000);
    assert_eq!(w.balance(&w.agents[1].payout), 7_000_000);
    assert_eq!(w.balance(&w.agents[2].payout), 3_000_000);
    assert_eq!(w.balance(&w.escrow_id), 0);
    for i in 0..3 {
        assert_eq!(w.rep(i).completed, 1);
    }
    let expected = EscrowReleased { task_id: task, kind: ReleaseKind::TeamSettled, amount: 20_000_000 };
    assert_eq!(
        vec![&w.env, events.get_unchecked(events.len() - 1)],
        vec![&w.env, (w.escrow_id.clone(), expected.topics(&w.env), expected.data(&w.env))]
    );
}

#[test]
fn settle_team_is_for_teams() {
    let w = World::new();
    w.fund("task-1", &[1_000_000]);
    w.submit_all("task-1", 1);
    assert_eq!(w.escrow().try_settle_team(&w.s("task-1")), Err(Ok(Error::UseApprove)));
}

// --- Time-outs -----------------------------------------------------------------------------------------------------

#[test]
fn anyone_refunds_the_client_after_the_deadline() {
    let w = World::new();
    w.fund("task-1", &[10_000_000, 5_000_000]);
    w.escrow().submit(&w.s("task-1"), &w.agents[0].handle, &w.hash(1));
    let task = w.s("task-1");
    assert_eq!(w.escrow().try_refund_expired(&task), Err(Ok(Error::DeadlineNotReached)));
    w.advance(3_600);
    assert_eq!(w.escrow().try_refund_expired(&task), Err(Ok(Error::DeadlineNotReached)));
    w.advance(1);

    w.env.set_auths(&[]);
    w.escrow().refund_expired(&task);
    assert!(w.env.auths().is_empty(), "no signature is needed");
    assert_eq!(w.balance(&w.client), CLIENT_FUNDS);
    assert_eq!(w.balance(&w.escrow_id), 0);
    assert_eq!(w.status("task-1"), Status::Refunded);
    assert_eq!(w.rep(0), Reputation::default(), "the agent that delivered is not counted as refunded");
    assert_eq!(w.rep(1), Reputation { completed: 0, refunded: 1, disputed: 0 });
}

#[test]
fn a_delivered_escrow_cannot_be_refunded_for_the_deadline() {
    let w = World::new();
    w.fund("task-1", &[1_000_000]);
    w.submit_all("task-1", 1);
    w.advance(10_000);
    assert_eq!(w.escrow().try_refund_expired(&w.s("task-1")), Err(Ok(Error::WrongStatus)));
}

#[test]
fn anyone_releases_after_the_review_window() {
    let w = World::new();
    w.fund("task-1", &[10_000_000]);
    w.advance(100);
    w.submit_all("task-1", 1);
    let task = w.s("task-1");
    w.advance(86_399);
    assert_eq!(w.escrow().try_release_after_review(&task), Err(Ok(Error::ReviewWindowOpen)));
    w.advance(1);

    w.env.set_auths(&[]);
    w.escrow().release_after_review(&task);
    assert!(w.env.auths().is_empty(), "no signature is needed");
    assert_eq!(w.balance(&w.agents[0].payout), 10_000_000);
    assert_eq!(w.status("task-1"), Status::Released);
    assert_eq!(w.rep(0).completed, 1);
}

// --- Disputes ------------------------------------------------------------------------------------------------------

#[test]
fn the_client_rejects_within_the_review_window_and_the_arbiter_splits() {
    let w = World::new();
    w.fund("task-1", &[10_000_000]);
    w.submit_all("task-1", 1);
    let task = w.s("task-1");
    let reason = w.hash(9);

    w.only_auth(&w.agents[0].owner, "reject", (task.clone(), reason.clone()).into_val(&w.env));
    assert!(w.escrow().try_reject(&task, &reason).is_err());

    w.env.mock_all_auths();
    w.advance(500);
    w.escrow().reject(&task, &reason);
    let escrow = w.escrow().escrow(&task);
    assert_eq!(escrow.status, Status::Disputed);
    assert_eq!(escrow.disputed_at, START + 500);
    assert_eq!(escrow.reject_reason, Some(reason));
    assert_eq!(w.escrow().try_approve(&task), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.escrow().try_release_after_review(&task), Err(Ok(Error::WrongStatus)));

    for wrong in [w.client.clone(), w.other_arbiter.clone(), w.operator.clone(), w.agents[0].owner.clone()] {
        w.only_auth(&wrong, "arbitrate", (task.clone(), 4_000_000i128).into_val(&w.env));
        assert!(w.escrow().try_arbitrate(&task, &4_000_000).is_err());
    }

    w.env.mock_all_auths();
    assert_eq!(w.escrow().try_arbitrate(&task, &10_000_001), Err(Ok(Error::InvalidAmount)));
    assert_eq!(w.escrow().try_arbitrate(&task, &-1), Err(Ok(Error::InvalidAmount)));
    w.escrow().arbitrate(&task, &4_000_000);
    assert_eq!(w.env.auths()[0].0, w.arbiter);
    assert_eq!(w.balance(&w.client), CLIENT_FUNDS - 6_000_000);
    assert_eq!(w.balance(&w.agents[0].payout), 6_000_000);
    assert_eq!(w.balance(&w.arbiter), 0);
    assert_eq!(w.balance(&w.escrow_id), 0);
    assert_eq!(w.status("task-1"), Status::Resolved);
    assert_eq!(w.rep(0), Reputation { completed: 0, refunded: 0, disputed: 1 });
}

#[test]
fn rejection_closes_with_the_review_window() {
    let w = World::new();
    w.fund("task-1", &[1_000_000]);
    w.submit_all("task-1", 1);
    w.advance(86_400);
    assert_eq!(w.escrow().try_reject(&w.s("task-1"), &w.hash(1)), Err(Ok(Error::ReviewWindowClosed)));
}

#[test]
fn rejection_needs_a_delivery() {
    let w = World::new();
    w.fund("task-1", &[1_000_000]);
    assert_eq!(w.escrow().try_reject(&w.s("task-1"), &w.hash(1)), Err(Ok(Error::WrongStatus)));
}

#[test]
fn the_arbiter_only_rules_on_disputes() {
    let w = World::new();
    w.fund("task-1", &[1_000_000]);
    w.submit_all("task-1", 1);
    assert_eq!(w.escrow().try_arbitrate(&w.s("task-1"), &0), Err(Ok(Error::WrongStatus)));
}

#[test]
fn client_and_agents_settle_a_team_dispute_together() {
    let w = World::new();
    w.fund("team-1", &[6_000_000, 3_000_000]);
    w.submit_all("team-1", 2);
    let task = w.s("team-1");
    w.escrow().reject(&task, &w.hash(1));

    // The client alone, or the client and only one owner, cannot settle.
    w.only_auth(&w.client, "settle_mutual", (task.clone(), 3_000_000i128).into_val(&w.env));
    assert!(w.escrow().try_settle_mutual(&task, &3_000_000).is_err());

    w.env.mock_all_auths();
    w.escrow().settle_mutual(&task, &3_000_000);
    let signers: std::vec::Vec<Address> = w.env.auths().into_iter().map(|(a, _)| a).collect();
    assert_eq!(signers, std::vec![w.client.clone(), w.agents[0].owner.clone(), w.agents[1].owner.clone()]);
    assert_eq!(w.balance(&w.client), CLIENT_FUNDS - 6_000_000);
    assert_eq!(w.balance(&w.agents[0].payout), 4_000_000);
    assert_eq!(w.balance(&w.agents[1].payout), 2_000_000);
    assert_eq!(w.balance(&w.escrow_id), 0);
    assert_eq!(w.rep(0).disputed, 1);
    assert_eq!(w.rep(1).disputed, 1);
}

#[test]
fn a_mutual_cancellation_before_delivery_counts_as_a_refund() {
    let w = World::new();
    w.fund("task-1", &[5_000_000]);
    w.escrow().settle_mutual(&w.s("task-1"), &5_000_000);
    assert_eq!(w.balance(&w.client), CLIENT_FUNDS);
    assert_eq!(w.rep(0), Reputation { completed: 0, refunded: 1, disputed: 0 });
}

#[test]
fn a_silent_arbiter_cannot_keep_the_money_locked() {
    let w = World::new();
    w.fund("task-1", &[10_000_001]);
    w.submit_all("task-1", 1);
    w.advance(10);
    w.escrow().reject(&w.s("task-1"), &w.hash(1));
    w.advance(ARBITRATION_TIMEOUT - 1);
    assert_eq!(w.escrow().try_split_after_arbitration_timeout(&w.s("task-1")), Err(Ok(Error::ArbitrationOpen)));
    w.advance(1);
    w.env.set_auths(&[]);
    w.escrow().split_after_arbitration_timeout(&w.s("task-1"));
    assert!(w.env.auths().is_empty());
    assert_eq!(w.balance(&w.agents[0].payout), 5_000_000);
    assert_eq!(w.balance(&w.client), CLIENT_FUNDS - 5_000_000);
    assert_eq!(w.rep(0).disputed, 1);
}

// --- Closed escrows ------------------------------------------------------------------------------------------------

#[test]
fn a_closed_escrow_cannot_move_again() {
    let w = World::new();
    w.fund("task-1", &[1_000_000]);
    w.submit_all("task-1", 1);
    let task = w.s("task-1");
    w.escrow().approve(&task);
    w.advance(MAX_DELIVERY_SECONDS + MAX_REVIEW_SECONDS + ARBITRATION_TIMEOUT);
    assert_eq!(w.escrow().try_approve(&task), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.escrow().try_settle_team(&task), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.escrow().try_reject(&task, &w.hash(1)), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.escrow().try_refund_expired(&task), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.escrow().try_release_after_review(&task), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.escrow().try_settle_mutual(&task, &0), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.escrow().try_arbitrate(&task, &0), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.escrow().try_split_after_arbitration_timeout(&task), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.escrow().try_submit(&task, &w.agents[0].handle, &w.hash(1)), Err(Ok(Error::WrongStatus)));
    assert_eq!(w.balance(&w.agents[0].payout), 1_000_000);
}

#[test]
fn anyone_can_extend_an_escrow_ttl() {
    let w = World::new();
    w.fund("task-1", &[1_000_000]);
    w.env.set_auths(&[]);
    w.escrow().extend_ttl(&w.s("task-1"));
    assert!(w.env.auths().is_empty());
    assert_eq!(w.escrow().try_extend_ttl(&w.s("missing")), Err(Ok(Error::NotFound)));
}

#[test]
fn the_deployment_fixes_token_and_registry() {
    let w = World::new();
    assert_eq!(w.escrow().token(), w.token_id);
    assert_eq!(w.escrow().registry(), w.registry_id);
    assert_eq!(w.registry().escrow(), w.escrow_id);
}

// --- Failed transfers ----------------------------------------------------------------------------------------------

#[test]
fn a_client_that_cannot_receive_does_not_block_the_agent() {
    let w = World::new();
    w.fund("task-1", &[10_000_000]);
    w.submit_all("task-1", 1);
    let task = w.s("task-1");
    w.escrow().reject(&task, &w.hash(1));
    let usdc = StellarAssetClient::new(&w.env, &w.token_id);
    usdc.set_authorized(&w.client, &false);

    w.escrow().arbitrate(&task, &4_000_000);
    assert_eq!(w.balance(&w.agents[0].payout), 6_000_000, "the agent is paid");
    assert_eq!(w.status("task-1"), Status::Resolved);
    assert_eq!(w.escrow().owed(&task, &w.client), 4_000_000);
    assert_eq!(w.balance(&w.escrow_id), 4_000_000);

    // While the client still cannot receive, a claim fails and the debt stays.
    assert!(w.escrow().try_claim(&task, &w.client).is_err());
    assert_eq!(w.escrow().owed(&task, &w.client), 4_000_000);

    usdc.set_authorized(&w.client, &true);
    w.env.set_auths(&[]);
    assert_eq!(w.escrow().claim(&task, &w.client), 4_000_000);
    assert!(w.env.auths().is_empty(), "anyone can push the claim; the money only goes to the client");
    assert_eq!(w.balance(&w.client), CLIENT_FUNDS - 6_000_000);
    assert_eq!(w.balance(&w.escrow_id), 0);
    assert_eq!(w.escrow().try_claim(&task, &w.client), Err(Ok(Error::NothingOwed)));
}

#[test]
fn an_agent_that_cannot_receive_does_not_block_the_others() {
    let w = World::new();
    w.fund("team-1", &[4_000_000, 6_000_000]);
    w.submit_all("team-1", 2);
    let task = w.s("team-1");
    let usdc = StellarAssetClient::new(&w.env, &w.token_id);
    usdc.set_authorized(&w.agents[0].payout, &false);

    w.escrow().settle_team(&task);
    assert_eq!(w.status("team-1"), Status::Released);
    assert_eq!(w.balance(&w.agents[1].payout), 6_000_000);
    assert_eq!(w.balance(&w.agents[0].payout), 0);
    assert_eq!(w.escrow().owed(&task, &w.agents[0].payout), 4_000_000);
    assert_eq!(w.escrow().owed(&task, &w.agents[1].payout), 0);

    usdc.set_authorized(&w.agents[0].payout, &true);
    w.escrow().claim(&task, &w.agents[0].payout);
    assert_eq!(w.balance(&w.agents[0].payout), 4_000_000);
    assert_eq!(w.balance(&w.escrow_id), 0);
}
