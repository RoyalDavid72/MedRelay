<p align="center">
  <img src="docs/medrelay-banner.svg" alt="MedRelay: See shortages before shelves go empty" width="100%">
</p>

<h1 align="center">MedRelay</h1>

<p align="center">
  <strong>Forecast stockouts. Move supplies. Plan replenishment.</strong><br>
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

Open [http://127.0.0.1:4177](http://127.0.0.1:4177). MedRelay opens in **Simulation** when you have admin or open-local access. Click **Load 3-Facility Scenario** if it is empty. The header labels the active workspace. Use the sun/moon switch at the bottom of the sidebar to change themes; your choice stays in your browser. On phones, open **Menu** to find the switch and workspace sections and **Settings** to load or reset simulation presets. **Turn off simulation** opens **Operations**, which starts empty on a fresh installation.

## Walkthrough

| Step | Where to go | What to look for |
| :--- | :--- | :--- |
| **01 · Forecast** | **Predictions** → Medicine X at Facility A | Starting stock, the first projected shortage date, and stock trajectories before and after proposed transfers. |
| **02 · Match** | **Redistribution** → Facility B to Facility A | The donor lot, arrival date, expiry date, and donor reserve. At baseline, you can approve a simulated transfer and record its receipt. |
| **03 · Stress-test** | **Predictions** → set **Transport delay** to **+4 days** | Late routes lose their usefulness. What-if proposals are read-only. If you already approved or received a simulated transfer, reload the preset before comparing. |
| **04 · Replenish** | **Procurement** → reorder recommendations and **Uncovered gap** | See what is recommended for purchase and what would still be short before a supplier can deliver. |
| **05 · Explain** | **Reports** → supply planning summary | See the reasoning behind shortages and recommendations, plus a printable summary and audit trail. |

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
| Synthetic fixtures, tests, and benchmark | [src/scenarios.js](src/scenarios.js), [test/medrelay.test.js](test/medrelay.test.js), [scripts/forecast-benchmark.js](scripts/forecast-benchmark.js) |

**Model selection:** MedRelay compares a moving average and a weekday baseline. With at least 35 observations, it also evaluates a regularized model trained on trends and weekdays. The trained model is used only when it beats both baselines on seven rolling holdout observations. MedRelay flags missing demand history rather than inventing a forecast.

**Inventory rules:** The planner projects usage from the earliest-expiring lots first. Transfers must arrive in time, remain usable under forecast demand, and leave the donor at or above its reserve. Future-date previews account for intervening demand, expiry, and scheduled arrivals without writing to the database.

## Validation

```bash
npm test
node scripts/forecast-benchmark.js
```

The tests cover forecast selection, future-start inventory, expiry, donor reserves, simulation isolation, transfer approval and duplicate receipt, role permissions, and backup and restore.

| Synthetic forecast benchmark | Previous selector | Updated selector |
| :--- | ---: | ---: |
| Bundled scenarios: mean absolute demand error | 0.00 units | 0.00 units |
| Trend and flat stress cases: mean absolute demand error | 3.13 units | **1.31 units** |
| Stress cases: false stockout alarms | 2 of 48 | **0 of 48** |
| Stress cases: missed stockouts | 0 | 0 |

The benchmark forecasts the last seven days of synthetic histories using only earlier data to fit and select models. Its stockout checks use simulated starting stock, not real facility outcomes. Average warning lead time on correctly detected shortages was unchanged in the stress cases.

## Deployment

MedRelay is configured for **Render** via [render.yaml](render.yaml) on the `free` Node.js plan (`NODE_VERSION: 22`, health check `/healthz`, start command `npm start`).

| Variable | Render / staging setup |
| :--- | :--- |
| `HOST` | `0.0.0.0` |
| `PORT` | Assigned automatically by Render (`4177` locally) |
| `MEDRELAY_DB` | `/tmp/inventory.sqlite` on Render free tier (`.data/inventory.sqlite` locally) |
| `MEDRELAY_OPEN_ACCESS` | `true` on Render to disable login (`false`/unset enables key-based auth) |
| `MEDRELAY_AUTO_SEED` | Optional: `three-facility` or `regional-network`. Seeds Simulation only. |

See [.env.example](.env.example) for optional operator/viewer credentials and host/origin settings. Set actual secrets in the Render dashboard, not in Git.

- **Operations** uses SQLite. On Render's free tier, the filesystem is ephemeral and resets whenever the instance sleeps or restarts; attach a paid Render disk and set `MEDRELAY_DB=/data/inventory.sqlite` if you need Operations data to persist across restarts.
- **Simulation** is admin-only and shared by admins on the same server. It resets on restart, never writes to Operations, and creates slips marked not valid for authorization.

Use only synthetic data on the open Render instance. The scenario is shared across visitors, so reload the preset before presenting if someone has changed it. Never commit credentials, database files, or exports of real inventory.
