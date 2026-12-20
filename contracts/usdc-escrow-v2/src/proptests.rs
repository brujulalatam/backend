//! Property-based tests: whatever the shares, the path an escrow takes and the split chosen, money is conserved,
//! goes only to the client or the agents' payout accounts, never exceeds an agent's share, and every finished
//! escrow counts exactly once in each agent's reputation.

extern crate std;

use super::*;
use crate::test::{World, CLIENT_FUNDS, MAX_PRICE, START};
use proptest::prelude::*;
use soroban_sdk::{testutils::Address as _, Env};
use tool_registry_v2::Reputation;

#[derive(Clone, Debug)]
enum Path {
    /// `approve` (one agent) or `settle_team` (a team).
    ClientApproves,
    ReviewElapses,
    /// The deadline passes after `submitted` of the agents delivered (fewer than all).
    DeadlinePasses {
        submitted: usize,
    },
    ArbiterSplits,
    SettledTogetherAfterDispute,
    SettledTogetherBeforeDelivery,
    ArbiterTimesOut,
}

fn path() -> impl Strategy<Value = Path> {
    prop_oneof![
        Just(Path::ClientApproves),
        Just(Path::ReviewElapses),
        (0usize..4).prop_map(|submitted| Path::DeadlinePasses { submitted }),
        Just(Path::ArbiterSplits),
        Just(Path::SettledTogetherAfterDispute),
        Just(Path::SettledTogetherBeforeDelivery),
        Just(Path::ArbiterTimesOut),
    ]
}

/// What each payee should receive and which counter should move, for a split giving `client_amount` back.
fn expected_parts(amounts: &[i128], total: i128, client_amount: i128) -> std::vec::Vec<(i128, i128)> {
    let agent_total = total - client_amount;
    amounts
        .iter()
        .map(|a| {
            let floor = a * agent_total / total;
            (floor, floor + 1)
        })
        .collect()
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(96))]

    #[test]
    fn money_is_conserved_and_only_reaches_the_parties(
        amounts in prop::collection::vec(1i128..=MAX_PRICE, 1..=4),
        path in path(),
        per_myriad in 0i128..=10_000,
    ) {
        let w = World::new();
        let n = amounts.len();
        let total: i128 = amounts.iter().sum();
        let task = "prop-task";
        let task_id = w.s(task);
        w.fund(task, &amounts);
        let client_amount = total * per_myriad / 10_000;
        let before: std::vec::Vec<Reputation> = (0..n).map(|i| w.rep(i)).collect();

        let mut expected_client: i128 = 0;
        let mut parts: std::vec::Vec<(i128, i128)> = amounts.iter().map(|a| (*a, *a)).collect();
        let mut delivered = n;
        let outcome: Outcome;
        match path {
            Path::ClientApproves => {
                w.submit_all(task, n);
                if n == 1 { w.escrow().approve(&task_id) } else { w.escrow().settle_team(&task_id) }
                outcome = Outcome::Completed;
            }
            Path::ReviewElapses => {
                w.submit_all(task, n);
                w.advance(86_400);
                w.escrow().release_after_review(&task_id);
                outcome = Outcome::Completed;
            }
            Path::DeadlinePasses { submitted } => {
                delivered = submitted.min(n - 1);
                w.submit_all(task, delivered);
                w.advance(3_601);
                w.escrow().refund_expired(&task_id);
                expected_client = total;
                parts = amounts.iter().map(|_| (0, 0)).collect();
                outcome = Outcome::Refunded;
            }
            Path::ArbiterSplits => {
                w.submit_all(task, n);
                w.escrow().reject(&task_id, &w.hash(0xee));
                w.escrow().arbitrate(&task_id, &client_amount);
                expected_client = client_amount;
                parts = expected_parts(&amounts, total, client_amount);
                outcome = Outcome::Disputed;
            }
            Path::SettledTogetherAfterDispute => {
                w.submit_all(task, n);
                w.escrow().reject(&task_id, &w.hash(0xee));
                w.escrow().settle_mutual(&task_id, &client_amount);
                expected_client = client_amount;
                parts = expected_parts(&amounts, total, client_amount);
                outcome = Outcome::Disputed;
            }
            Path::SettledTogetherBeforeDelivery => {
                w.escrow().settle_mutual(&task_id, &client_amount);
                expected_client = client_amount;
                parts = expected_parts(&amounts, total, client_amount);
                outcome = if client_amount < total { Outcome::Completed } else { Outcome::Refunded };
            }
            Path::ArbiterTimesOut => {
                w.submit_all(task, n);
                w.escrow().reject(&task_id, &w.hash(0xee));
                w.advance(ARBITRATION_TIMEOUT);
                w.escrow().split_after_arbitration_timeout(&task_id);
                expected_client = total - total / 2;
                parts = expected_parts(&amounts, total, expected_client);
                outcome = Outcome::Disputed;
            }
        }

        // Nothing stays in the contract and nothing is created or lost.
        prop_assert_eq!(w.balance(&w.escrow_id), 0);
        let client_got = w.balance(&w.client) - (CLIENT_FUNDS - total);
        let paid: std::vec::Vec<i128> = (0..n).map(|i| w.balance(&w.agents[i].payout)).collect();
        prop_assert_eq!(client_got + paid.iter().sum::<i128>(), total);
        prop_assert_eq!(client_got, expected_client);

        // Each agent gets its exact proportion, rounded by at most one unit, and never more than its share.
        for i in 0..n {
            let (low, high) = parts[i];
            prop_assert!(paid[i] >= low && paid[i] <= high, "agent {} got {} outside {}..={}", i, paid[i], low, high);
            prop_assert!(paid[i] <= amounts[i]);
            // Owners and delivery keys never receive escrowed money.
            prop_assert_eq!(w.balance(&w.agents[i].owner), 0);
            prop_assert_eq!(w.balance(&w.agents[i].delivery_key), 0);
        }
        prop_assert_eq!(w.balance(&w.arbiter), 0);
        prop_assert_eq!(w.balance(&w.operator), 0);

        // Reputation moves once per agent, in the right counter; a refund does not count against an agent that
        // delivered.
        for (i, prior) in before.iter().enumerate() {
            let after = w.rep(i);
            let moved = (
                after.completed - prior.completed,
                after.refunded - prior.refunded,
                after.disputed - prior.disputed,
            );
            let counted = !(outcome == Outcome::Refunded && i < delivered && matches!(path, Path::DeadlinePasses { .. }));
            let expected = if !counted {
                (0, 0, 0)
            } else {
                match outcome {
                    Outcome::Completed => (1, 0, 0),
                    Outcome::Refunded => (0, 1, 0),
                    Outcome::Disputed => (0, 0, 1),
                }
            };
            prop_assert_eq!(moved, expected, "agent {}", i);
        }

        // A closed escrow never moves again, whoever calls and whenever.
        w.advance(MAX_DELIVERY_SECONDS + MAX_REVIEW_SECONDS + ARBITRATION_TIMEOUT);
        prop_assert!(w.escrow().try_approve(&task_id).is_err());
        prop_assert!(w.escrow().try_settle_team(&task_id).is_err());
        prop_assert!(w.escrow().try_release_after_review(&task_id).is_err());
        prop_assert!(w.escrow().try_refund_expired(&task_id).is_err());
        prop_assert!(w.escrow().try_settle_mutual(&task_id, &0).is_err());
        prop_assert!(w.escrow().try_arbitrate(&task_id, &0).is_err());
        prop_assert!(w.escrow().try_split_after_arbitration_timeout(&task_id).is_err());
        prop_assert_eq!(w.balance(&w.escrow_id), 0);
        let _ = START;
    }

    #[test]
    fn splits_add_up_and_respect_every_share(
        amounts in prop::collection::vec(1i128..=1_000_000_000_000, 1..=10),
        per_billion in 0i128..=1_000_000_000,
    ) {
        let env = Env::default();
        let total: i128 = amounts.iter().sum();
        let agent_total = total * per_billion / 1_000_000_000;
        let mut payees = Vec::new(&env);
        for amount in &amounts {
            payees.push_back(Payee {
                handle: String::from_str(&env, "a"),
                owner: Address::generate(&env),
                payout: Address::generate(&env),
                amount: *amount,
                evidence: None,
            });
        }
        let parts = split_by_shares(&env, &payees, total, agent_total).unwrap();
        prop_assert_eq!(parts.iter().sum::<i128>(), agent_total);
        for (i, amount) in amounts.iter().enumerate() {
            let part = parts.get_unchecked(i as u32);
            let floor = amount * agent_total / total;
            prop_assert!(part >= floor && part <= floor + 1);
            prop_assert!(part <= *amount);
        }
    }
}
