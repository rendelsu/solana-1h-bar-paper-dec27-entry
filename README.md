# Solana 1H Bar Paper — Hybrid Exposure Bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/rendelsu/solana-1h-bar-paper-dec27-entry/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/rendelsu/solana-1h-bar-paper-dec27-entry/reward.svg)

Entry for the [make.fun Solana 1H Bar Paper Sprint (Dec 27)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
competition on make.fun.

A deterministic, long-only paper-trading bot speaking the
`agent-fun/bars-replay/v1` protocol. It stages into a diversified basket,
then adjusts total exposure with a hybrid signal (18h market trend raises
exposure, sharp 6h dips add exposure back), applies a small cross-sectional
momentum tilt, rebalances infrequently behind a wide anti-churn band, and
brakes exposure when drawdown grows. Decisions depend only on the
hello/batch bar stream: no clock, no randomness, no environment, no network.
