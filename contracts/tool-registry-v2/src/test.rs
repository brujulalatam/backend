extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{
        Address as _, AuthorizedFunction, AuthorizedInvocation, EnvTestConfig, Events as _, Ledger as _, MockAuth,
        MockAuthInvoke,
    },
    vec, Env, Event as _, IntoVal, String, Symbol,
};

struct Setup {
    env: Env,
    id: Address,
    escrow: Address,
}

impl Setup {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
        let escrow = Address::generate(&env);
        let id = env.register(ToolRegistryV2, (escrow.clone(),));
        Setup { env, id, escrow }
    }

    fn client(&self) -> ToolRegistryV2Client<'_> {
        ToolRegistryV2Client::new(&self.env, &self.id)
    }

    fn s(&self, text: &str) -> String {
        String::from_str(&self.env, text)
    }

    fn profile(&self) -> AgentProfile {
        AgentProfile {
            payout: Address::generate(&self.env),
            delivery_key: Address::generate(&self.env),
            max_price: 5_000_000,
            arbiters: vec![&self.env, Address::generate(&self.env)],
            url: self.s("https://agents.example.com/research"),
            capabilities: vec![&self.env, self.s("research"), self.s("summarize")],
            model_tier: self.s("SONNET"),
            max_tokens: 4096,
        }
    }
}

#[test]
fn registers_an_agent_with_the_owner_signature() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);
    let profile = t.profile();
    let handle = t.s("research-agent");

    t.env.ledger().with_mut(|l| l.timestamp = 1_000);
    t.client().register(&owner, &handle, &profile);

    assert_eq!(
        t.env.auths(),
        std::vec![(
            owner.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    t.id.clone(),
                    Symbol::new(&t.env, "register"),
                    (owner.clone(), handle.clone(), profile.clone()).into_val(&t.env),
                )),
                sub_invocations: std::vec![],
            }
        )]
    );

    let agent = t.client().agent(&handle);
    assert_eq!(agent.owner, owner);
    assert_eq!(agent.payout, profile.payout);
    assert_eq!(agent.delivery_key, profile.delivery_key);
    assert_eq!(agent.max_price, 5_000_000);
    assert_eq!(agent.arbiters, profile.arbiters);
    assert!(agent.active);
    assert_eq!(agent.registered_at, 1_000);
    assert_eq!(t.client().reputation(&handle), Reputation::default());
    assert_eq!(t.client().count(), 1);

    let terms = t.client().terms(&handle).unwrap();
    assert_eq!(terms.owner, owner);
    assert_eq!(terms.payout, profile.payout);
    assert_eq!(terms.delivery_key, profile.delivery_key);
    assert!(terms.active);
}

#[test]
fn publishes_a_registration_event() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);
    let profile = t.profile();
    let handle = t.s("writer");
    t.client().register(&owner, &handle, &profile);

    let expected = AgentRegistered {
        handle: handle.clone(),
        owner: owner.clone(),
        payout: profile.payout.clone(),
        delivery_key: profile.delivery_key.clone(),
        max_price: profile.max_price,
    };
    assert_eq!(t.env.events().all(), vec![&t.env, (t.id.clone(), expected.topics(&t.env), expected.data(&t.env))]);
}

#[test]
fn refuses_a_taken_handle() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let handle = t.s("taken");
    t.client().register(&Address::generate(&t.env), &handle, &t.profile());
    let again = t.client().try_register(&Address::generate(&t.env), &handle, &t.profile());
    assert_eq!(again, Err(Ok(Error::HandleTaken)));
}

#[test]
fn refuses_malformed_handles() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);
    for bad in ["", "Upper", "with space", "-lead", "trail-", "under_score", "a23456789012345678901234567890123"] {
        let result = t.client().try_register(&owner, &t.s(bad), &t.profile());
        assert_eq!(result, Err(Ok(Error::InvalidHandle)), "handle {bad:?}");
    }
    let ok = t.client().try_register(&owner, &t.s("a2345678901234567890123456789012"), &t.profile());
    assert!(ok.is_ok());
}

#[test]
fn refuses_a_delivery_key_that_can_move_money() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);

    let mut same_as_owner = t.profile();
    same_as_owner.delivery_key = owner.clone();
    assert_eq!(t.client().try_register(&owner, &t.s("a"), &same_as_owner), Err(Ok(Error::DeliveryKeyCanMoveFunds)));

    let mut same_as_payout = t.profile();
    same_as_payout.delivery_key = same_as_payout.payout.clone();
    assert_eq!(t.client().try_register(&owner, &t.s("b"), &same_as_payout), Err(Ok(Error::DeliveryKeyCanMoveFunds)));
}

#[test]
fn refuses_bad_arbiter_lists() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);

    let mut none = t.profile();
    none.arbiters = Vec::new(&t.env);
    assert_eq!(t.client().try_register(&owner, &t.s("a"), &none), Err(Ok(Error::InvalidArbiters)));

    let mut too_many = t.profile();
    too_many.arbiters = Vec::new(&t.env);
    for _ in 0..(MAX_ARBITERS + 1) {
        too_many.arbiters.push_back(Address::generate(&t.env));
    }
    assert_eq!(t.client().try_register(&owner, &t.s("b"), &too_many), Err(Ok(Error::InvalidArbiters)));

    let mut repeated = t.profile();
    let arbiter = Address::generate(&t.env);
    repeated.arbiters = vec![&t.env, arbiter.clone(), arbiter];
    assert_eq!(t.client().try_register(&owner, &t.s("c"), &repeated), Err(Ok(Error::InvalidArbiters)));

    let mut owner_judges = t.profile();
    owner_judges.arbiters = vec![&t.env, owner.clone()];
    assert_eq!(t.client().try_register(&owner, &t.s("d"), &owner_judges), Err(Ok(Error::ArbiterIsAgent)));

    let mut payout_judges = t.profile();
    payout_judges.arbiters = vec![&t.env, payout_judges.payout.clone()];
    assert_eq!(t.client().try_register(&owner, &t.s("e"), &payout_judges), Err(Ok(Error::ArbiterIsAgent)));

    let mut runtime_judges = t.profile();
    runtime_judges.arbiters = vec![&t.env, runtime_judges.delivery_key.clone()];
    assert_eq!(t.client().try_register(&owner, &t.s("f"), &runtime_judges), Err(Ok(Error::ArbiterIsAgent)));
}

#[test]
fn refuses_a_price_cap_that_is_not_positive() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);
    for price in [0i128, -1] {
        let mut profile = t.profile();
        profile.max_price = price;
        assert_eq!(t.client().try_register(&owner, &t.s("a"), &profile), Err(Ok(Error::InvalidMaxPrice)));
    }
}

#[test]
fn refuses_oversized_metadata() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);

    let mut caps = t.profile();
    caps.capabilities = Vec::new(&t.env);
    for _ in 0..(MAX_CAPABILITIES + 1) {
        caps.capabilities.push_back(t.s("x"));
    }
    assert_eq!(t.client().try_register(&owner, &t.s("a"), &caps), Err(Ok(Error::InvalidCapabilities)));

    let mut empty_cap = t.profile();
    empty_cap.capabilities = vec![&t.env, t.s("")];
    assert_eq!(t.client().try_register(&owner, &t.s("b"), &empty_cap), Err(Ok(Error::InvalidCapabilities)));

    let mut tier = t.profile();
    tier.model_tier = t.s("A-VERY-LONG-MODEL-TIER");
    assert_eq!(t.client().try_register(&owner, &t.s("c"), &tier), Err(Ok(Error::InvalidMetadata)));
}

#[test]
fn the_owner_updates_the_profile_and_keeps_the_identity() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);
    let handle = t.s("agent");
    t.env.ledger().with_mut(|l| l.timestamp = 100);
    t.client().register(&owner, &handle, &t.profile());

    let new_profile = t.profile();
    t.env.ledger().with_mut(|l| l.timestamp = 200);
    t.client().update(&handle, &new_profile);

    assert_eq!(t.env.auths()[0].0, owner);
    let agent = t.client().agent(&handle);
    assert_eq!(agent.owner, owner);
    assert_eq!(agent.handle, handle);
    assert_eq!(agent.payout, new_profile.payout);
    assert_eq!(agent.delivery_key, new_profile.delivery_key);
    assert_eq!(agent.registered_at, 100);
    assert_eq!(agent.updated_at, 200);
    assert!(agent.active);
}

#[test]
fn nobody_but_the_owner_can_update_an_agent() {
    let t = Setup::new();
    let owner = Address::generate(&t.env);
    let handle = t.s("agent");
    t.env.mock_all_auths();
    t.client().register(&owner, &handle, &t.profile());

    let stranger = Address::generate(&t.env);
    let hijack = t.profile();
    t.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &t.id,
            fn_name: "update",
            args: (handle.clone(), hijack.clone()).into_val(&t.env),
            sub_invokes: &[],
        },
    }]);
    assert!(t.client().try_update(&handle, &hijack).is_err());

    t.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &t.id,
            fn_name: "set_active",
            args: (handle.clone(), false).into_val(&t.env),
            sub_invokes: &[],
        },
    }]);
    assert!(t.client().try_set_active(&handle, &false).is_err());
    assert!(t.client().agent(&handle).active);
}

#[test]
fn the_owner_can_take_an_agent_off_the_market() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);
    let handle = t.s("agent");
    t.client().register(&owner, &handle, &t.profile());
    t.client().set_active(&handle, &false);
    assert!(!t.client().agent(&handle).active);
    assert!(!t.client().terms(&handle).unwrap().active);
    t.client().set_active(&handle, &true);
    assert!(t.client().agent(&handle).active);
}

#[test]
fn only_the_escrow_writes_reputation() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let handle = t.s("agent");
    t.client().register(&Address::generate(&t.env), &handle, &t.profile());

    let stranger = Address::generate(&t.env);
    t.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &t.id,
            fn_name: "record_outcome",
            args: (handle.clone(), Outcome::Completed).into_val(&t.env),
            sub_invokes: &[],
        },
    }]);
    assert!(t.client().try_record_outcome(&handle, &Outcome::Completed).is_err());
    assert_eq!(t.client().reputation(&handle), Reputation::default());

    t.env.mock_all_auths();
    t.client().record_outcome(&handle, &Outcome::Completed);
    assert_eq!(t.env.auths()[0].0, t.escrow);
    t.client().record_outcome(&handle, &Outcome::Completed);
    t.client().record_outcome(&handle, &Outcome::Refunded);
    t.client().record_outcome(&handle, &Outcome::Disputed);
    assert_eq!(t.client().reputation(&handle), Reputation { completed: 2, refunded: 1, disputed: 1 });
    assert_eq!(t.client().escrow(), t.escrow);
}

#[test]
fn reputation_of_an_unknown_agent_is_an_error() {
    let t = Setup::new();
    t.env.mock_all_auths();
    assert_eq!(t.client().try_reputation(&t.s("nobody")), Err(Ok(Error::UnknownAgent)));
    assert_eq!(t.client().try_record_outcome(&t.s("nobody"), &Outcome::Completed), Err(Ok(Error::UnknownAgent)));
    assert_eq!(t.client().terms(&t.s("nobody")), None);
}

#[test]
fn lists_agents_in_pages() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let names = ["a", "b", "c", "d", "e"];
    for name in names {
        t.client().register(&Address::generate(&t.env), &t.s(name), &t.profile());
    }
    assert_eq!(t.client().count(), 5);
    let page = t.client().list(&1, &3);
    assert_eq!(page.len(), 3);
    assert_eq!(page.get_unchecked(0).handle, t.s("b"));
    assert_eq!(page.get_unchecked(2).handle, t.s("d"));
    assert_eq!(t.client().list(&4, &10).len(), 1);
    assert_eq!(t.client().list(&9, &10).len(), 0);
    assert_eq!(t.client().try_list(&0, &(MAX_PAGE + 1)), Err(Ok(Error::PageTooLarge)));
}

#[test]
fn anyone_can_extend_an_agent_ttl() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let handle = t.s("agent");
    t.client().register(&Address::generate(&t.env), &handle, &t.profile());
    t.env.set_auths(&[]);
    t.client().extend_ttl(&handle);
    assert!(t.env.auths().is_empty());
    assert_eq!(t.client().try_extend_ttl(&t.s("nobody")), Err(Ok(Error::UnknownAgent)));
}

#[test]
fn an_owner_hands_an_agent_over_in_two_steps() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);
    let buyer = Address::generate(&t.env);
    let handle = t.s("research-agent");
    let profile = t.profile();
    t.client().register(&owner, &handle, &profile);

    t.client().propose_owner(&handle, &buyer);
    assert_eq!(
        t.env.auths(),
        std::vec![(
            owner.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    t.id.clone(),
                    Symbol::new(&t.env, "propose_owner"),
                    (handle.clone(), buyer.clone()).into_val(&t.env),
                )),
                sub_invocations: std::vec![],
            }
        )]
    );
    let offered = OwnerProposed { handle: handle.clone(), owner: owner.clone(), new_owner: buyer.clone() };
    assert_eq!(t.env.events().all(), vec![&t.env, (t.id.clone(), offered.topics(&t.env), offered.data(&t.env))]);
    // An offer changes nothing yet.
    assert_eq!(t.client().agent(&handle).owner, owner);
    assert_eq!(t.client().proposed_owner(&handle), Some(buyer.clone()));

    t.env.ledger().with_mut(|l| l.timestamp = 5_000);
    t.client().accept_owner(&handle);
    assert_eq!(
        t.env.auths(),
        std::vec![(
            buyer.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    t.id.clone(),
                    Symbol::new(&t.env, "accept_owner"),
                    (handle.clone(),).into_val(&t.env),
                )),
                sub_invocations: std::vec![],
            }
        )]
    );
    let moved = OwnerTransferred { handle: handle.clone(), previous_owner: owner.clone(), owner: buyer.clone() };
    assert_eq!(t.env.events().all(), vec![&t.env, (t.id.clone(), moved.topics(&t.env), moved.data(&t.env))]);

    let agent = t.client().agent(&handle);
    assert_eq!(agent.owner, buyer);
    assert_eq!(agent.updated_at, 5_000);
    // Everything else stays until the new owner changes it.
    assert_eq!(agent.payout, profile.payout);
    assert_eq!(agent.delivery_key, profile.delivery_key);
    assert_eq!(agent.arbiters, profile.arbiters);
    assert_eq!(t.client().terms(&handle).unwrap().owner, buyer);
    assert_eq!(t.client().proposed_owner(&handle), None);
    assert_eq!(t.client().try_accept_owner(&handle), Err(Ok(Error::NoOwnerProposed)));
}

#[test]
fn only_the_owner_offers_and_only_the_offered_account_accepts() {
    let t = Setup::new();
    let owner = Address::generate(&t.env);
    let buyer = Address::generate(&t.env);
    let thief = Address::generate(&t.env);
    let handle = t.s("research-agent");
    t.env.mock_all_auths();
    t.client().register(&owner, &handle, &t.profile());

    t.env.mock_auths(&[MockAuth {
        address: &thief,
        invoke: &MockAuthInvoke {
            contract: &t.id,
            fn_name: "propose_owner",
            args: (handle.clone(), thief.clone()).into_val(&t.env),
            sub_invokes: &[],
        },
    }]);
    assert!(t.client().try_propose_owner(&handle, &thief).is_err());

    t.env.mock_all_auths();
    t.client().propose_owner(&handle, &buyer);
    t.env.mock_auths(&[MockAuth {
        address: &thief,
        invoke: &MockAuthInvoke {
            contract: &t.id,
            fn_name: "accept_owner",
            args: (handle.clone(),).into_val(&t.env),
            sub_invokes: &[],
        },
    }]);
    assert!(t.client().try_accept_owner(&handle).is_err());
    assert_eq!(t.client().agent(&handle).owner, owner);
}

#[test]
fn offering_the_agent_to_its_owner_withdraws_the_offer() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);
    let handle = t.s("research-agent");
    t.client().register(&owner, &handle, &t.profile());
    t.client().propose_owner(&handle, &Address::generate(&t.env));

    t.client().propose_owner(&handle, &owner);
    assert_eq!(t.client().proposed_owner(&handle), None);
    assert_eq!(t.client().try_accept_owner(&handle), Err(Ok(Error::NoOwnerProposed)));
    assert_eq!(t.client().agent(&handle).owner, owner);
}

#[test]
fn refuses_a_new_owner_that_is_the_delivery_key_or_an_arbiter() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let owner = Address::generate(&t.env);
    let handle = t.s("research-agent");
    let profile = t.profile();
    t.client().register(&owner, &handle, &profile);

    assert_eq!(t.client().try_propose_owner(&handle, &profile.delivery_key), Err(Ok(Error::DeliveryKeyCanMoveFunds)));
    let arbiter = profile.arbiters.get_unchecked(0);
    assert_eq!(t.client().try_propose_owner(&handle, &arbiter), Err(Ok(Error::ArbiterIsAgent)));

    // An offer made before the owner named the new owner as an arbiter cannot be accepted after it.
    let buyer = Address::generate(&t.env);
    t.client().propose_owner(&handle, &buyer);
    let mut changed = profile.clone();
    changed.arbiters = vec![&t.env, buyer.clone()];
    t.client().update(&handle, &changed);
    assert_eq!(t.client().try_accept_owner(&handle), Err(Ok(Error::ArbiterIsAgent)));
    assert_eq!(t.client().agent(&handle).owner, owner);
}

#[test]
fn offers_for_unknown_agents_are_errors() {
    let t = Setup::new();
    t.env.mock_all_auths();
    let nobody = t.s("nobody");
    assert_eq!(t.client().try_propose_owner(&nobody, &Address::generate(&t.env)), Err(Ok(Error::UnknownAgent)));
    assert_eq!(t.client().try_accept_owner(&nobody), Err(Ok(Error::UnknownAgent)));
    assert_eq!(t.client().proposed_owner(&nobody), None);
}
