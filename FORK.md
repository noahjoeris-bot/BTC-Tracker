# About this fork

[BTC Tracker](https://github.com/wilqq-the/BTC-Tracker) plus OKX exchange sync.

- `main` mirrors upstream. Never commit to it.
- `okx` (default) is upstream plus our changes. Pushing it runs the tests and publishes `ghcr.io/noahjoeris-bot/btc-tracker`.

## Updating to a new upstream version

```sh
gh repo sync noahjoeris-bot/BTC-Tracker --branch main
git fetch origin
git switch okx
git merge origin/main
git push
```

Back up the database before deploying a new version.

## What differs from upstream

New files, which can't conflict:

- `src/lib/exchanges/okx-adapter.ts`, `okx-credentials.ts`, their tests, `public/exchanges/okx.svg`
- `.github/workflows/fork-image.yml`, `FORK.md`

Small edits to upstream files:

- `src/lib/exchanges/types.ts`, `index.ts`: register OKX
- `src/components/ExchangeConnectionsPanel.tsx`: logo and passphrase field
- `src/lib/exchange-sync-service.ts`: the last sync date only moves when every trade was saved

The database schema, migrations, API and dependencies are unchanged, so the upstream image runs on the same data. It just can't sync OKX connections.

## OKX notes

- Create the API key with **Read** permission only. The region (global, EU, US/AU) is detected.
- Spot trades, simple trades and converts are imported.
- OKX only returns the last 3 months of spot and simple trades, and syncing is manual: press **Sync now** at least that often.
- Buys are recorded as the BTC received after OKX's fee, with the fee shown in the quote currency. USDT and USDC count as USD.
- Deposits, withdrawals and pairs priced in BTC (such as ETH-BTC) aren't imported.
- API clients send `apiSecret` as `<secret key>:<passphrase>`.
