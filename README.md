<p align="center">
  <img src="docs/medrelay-banner.svg" alt="MedRelay: See shortages before shelves go empty" width="100%">
</p>

<h1 align="center">MedRelay</h1>

<p align="center">
  <strong>Forecast stockouts. Find safe transfers. Plan replenishment.</strong><br>
  Medicine supply planning across healthcare facilities.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#walkthrough">Walkthrough</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#validation">Validation</a> ·
  <a href="#deployment">Deployment</a>
</p>

---

## Why MedRelay?

A clinic can run out of an essential medicine while a nearby hospital has stock that may expire unused. MedRelay combines daily demand, batch-level inventory, expiry dates, incoming orders, and transport routes to answer three questions:

**Where will stock run short? What can arrive in time? What still needs to be ordered?**

MedRelay provides decision support. It does not contact suppliers, place orders, or dispatch medicines.

## Quick start

**Requires Node.js 22.13 or newer.** SQLite is built into Node, and there are no third-party runtime packages to install.

```bash
git clone https://github.com/RoyalDavid72/MedRelay.git
cd MedRelay
npm start
```

Open [http://127.0.0.1:4177](http://127.0.0.1:4177). On a fresh local run with no keys configured, MedRelay opens in **Simulation**. Select **Load 3-Facility Scenario** to load sample data. On a phone, open **Menu → Settings → Load 3-Facility preset** instead.

Use the sun/moon switch at the bottom of the sidebar (inside **Menu** on phones). The browser remembers your choice. Select **Turn off simulation** to switch to **Operations**, which starts empty on a fresh installation.

## Walkthrough

| Step | Where to go | What to look for |
| :--- | :--- | :--- |
| **01 · Forecast** | **Predictions** → Medicine X at Facility A | Starting stock, the first projected shortage date, and stock trajectories before and after proposed transfers. |
| **02 · Match** | **Redistribution** → Facility B to Facility A | Inspect the proposed quantity, lot, arrival, expiry, and donor reserve. Leave it unapproved until after the comparison. |
| **03 · Stress-test** | **Predictions** → **Transport delay** → **+4 days disruption** | See which transfers no longer arrive in time. What-if proposals are read-only. If you already changed the stock or confirmed a transfer, reload the preset first. |
| **04 · Replenish** | **Procurement** → reorder recommendations and **Uncovered gap** | See what is recommended for purchase and what would still be short before a supplier can deliver. |
| **05 · Explain** | **Reports** → planning summary and **Decision Support & Supply Q&A** | See how demand, donor checks, and lead times explain the suggested action. The report includes a printable summary and audit history. |
| **06 · Verify the workflow** | **Redistribution** → **Return to baseline** | Select **Approve & reserve stock**, then **Record receipt** on the approved transfer. Approval reserves the donor stock; receipt moves it within Simulation only. |

> In a fixed-date run of the bundled scenario, proposed transfers covered **78 of 78 projected unmet units** at normal travel times. Adding four days of delay cut that to **16 of 78**, leaving **62** uncovered. This is a synthetic result; loading the preset on a different date can change the numbers. The fixed-date comparison (2026-12-05) is checked by `npm test`.

## What’s inside

| Section | Purpose |
| :--- | :--- |
| **Dashboard** | Network risk, stockout alerts, expiring lots, and transfer proposals at a glance. |
| **Inventory** | Stock and days of cover across facilities, record management, and CSV imports. |
| **Predictions** | Forecast dates and what-if controls for demand, travel time, horizon, and start date. |
| **Redistribution** | Lot-level matching, approvals, receipt and cancellation, and printable slips. |
| **Procurement** | Expiry watch, projected wastage, reorder guidance, and overdue receipts. |
| **Reports** | Planning summary, rule-based Supply Q&A, and audit history. |
| **Settings** | Simulation controls and operational JSON backup and restore. |

## Architecture

```text
Inventory · demand · expiry · incoming orders · routes
                          │
                          ▼
             Node.js API + SQLite storage
                          │
                          ▼
 Forecast demand → project lot usage → match eligible transfers
                          │
                          ▼
         Explain the plan + recommend replenishment
```

| Responsibility | Source |
| :--- | :--- |
| API, workspace selection, and approvals | [server.js](server.js) |
| Data validation, CSV, persistence, and backup | [src/data.js](src/data.js) |
| Stock projection and redistribution | [src/planner.js](src/planner.js) |
| Trained demand model | [src/demand-model.js](src/demand-model.js) |
| Sessions and role checks | [src/auth.js](src/auth.js) |
| Browser interface | [index.html](index.html), [web/app.js](web/app.js), [web/style.css](web/style.css) |
| Synthetic fixtures, tests, and benchmarks | [Scenarios](src/scenarios.js), [tests](test/medrelay.test.js), [forecast benchmark](scripts/forecast-benchmark.js), [planner benchmark](scripts/planner-benchmark.js) |

**Model selection:** With fewer than three observations in the previous 14 days, MedRelay flags insufficient history instead of issuing a forecast. Otherwise, it starts with a seven-observation moving average. With at least 28 observations in the last 90 days, it compares a weekday baseline using the most recent seven observations for rolling validation. At 35 observations it also tests a regularized trend-and-weekday model; that model is used only if it beats both baselines on the same validation window. Supply Q&A is rule-based and explains the current plan without an external model or API key.

**Inventory rules:** The planner projects usage from the earliest-expiring lots first. Transfers must arrive in time, remain usable under forecast demand, and leave the donor at or above its reserve. Future-date previews account for intervening demand, expiry, and scheduled arrivals without writing to the database. Transfer matching ranks feasible options; it does not claim a network-wide optimum.

## Validation

```bash
npm test
node scripts/forecast-benchmark.js
node scripts/planner-benchmark.js
```

The tests cover forecast selection, future-start inventory, expiry, donor reserves, simulation isolation, transfer approval and duplicate receipt, role permissions, and backup and restore.

| Synthetic forecast benchmark | Previous selector | Updated selector |
| :--- | ---: | ---: |
| Bundled scenarios: mean absolute demand error | 0.00 units | 0.00 units |
| Trend and flat stress cases: mean absolute demand error | 3.13 units | **1.31 units** |
| Stress cases: false stockout alarms | 2 of 48 | **0 of 48** |
| Stress cases: missed stockouts | 0 | 0 |

The benchmark forecasts the last seven days of synthetic histories using only earlier data to fit and select models. Its stockout checks use simulated starting stock, not real facility outcomes. Average warning lead time on correctly detected shortages was unchanged in the stress cases.

### Planner performance

Run `node scripts/planner-benchmark.js` to measure median time over seven warmed-up runs on the bundled scenarios and a synthetic 25-facility network. It times planner computation only, not HTTP, database reads, or page rendering.

| Synthetic network | Previous planner (`4b11bed`) | Optimized planner |
| :--- | ---: | ---: |
| 3 facilities | 45.3 ms | 15.5 ms |
| 5 facilities | 116.3 ms | 20.0 ms |
| 25 facilities | 556.3 ms | 89.3 ms |

Measured on one local machine with Node.js 25, using alternating runs on the same snapshots. The old and optimized planners returned identical full results across 15 checks, including delays, future dates, demand changes, and focused transfer matching. This measures speed, not forecast accuracy or production capacity.

**What to review:** Start with the three-facility walkthrough. Trace the forecast and first-expiring-first-out (FEFO) simulation in [src/planner.js](src/planner.js), then see how the [HTTP tests](test/medrelay.test.js) verify transfer approval, receipt, and simulation isolation. The expiry and procurement views explain what happens when a transfer is too late.

## Deployment

[render.yaml](render.yaml) defines a **Render** service for synthetic evaluation. It runs `npm test` as the build check and `npm start` to launch the app, with `/healthz` as the health check. The blueprint is configuration, not proof that a live service is running.

| Variable | Render / staging setup |
| :--- | :--- |
| `HOST` | `0.0.0.0` |
| `PORT` | Assigned automatically by Render (`4177` locally) |
| `MEDRELAY_DB` | `/tmp/inventory.sqlite` on Render free tier (`.data/inventory.sqlite` locally) |
| `MEDRELAY_OPEN_ACCESS` | The blueprint sets `true` for synthetic evaluation. Every visitor gets admin access without signing in. For protected hosting, leave it unset or set it to `false` **and** configure credentials. |
| `MEDRELAY_AUTO_SEED` | Optional: `three-facility` or `regional-network`. Seeds Simulation only. |

For protected hosting, set a non-placeholder `MEDRELAY_ADMIN_KEY` (24+ characters) and `SESSION_SECRET` (32+ characters). Operator and viewer keys are optional. [`.env.example`](.env.example) is a reference; `npm start` reads process environment variables and does not load a `.env` file by itself. Set secrets in the host’s environment, not in Git.

- **Operations** stores inventory in SQLite. The blueprint uses `/tmp/inventory.sqlite`, so do not rely on its records surviving a service restart or redeploy. Protected hosting that needs persistent records must put `MEDRELAY_DB` on persistent storage.
- **Simulation** is admin-only and shared by admins on the same server. It resets on restart, never writes to Operations, and creates slips marked not valid for authorization.

Use only synthetic data with the open-access blueprint. Simulation is shared across visitors, so reload the preset before presenting if someone has changed it. Never commit credentials, database files, or exports of real inventory.
