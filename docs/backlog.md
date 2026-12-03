# Arion backlog

Features identified for the Arion packages (core, pipeline, c1, db, server, node, analyst) and their AWS deployment.
Last updated 2026-11-28.

## Open

None.

## Done

| Item | Where |
|---|---|
| Redeploy arion-main with the latest code (Monitor page, progress endpoint, control experiments, fleet control) | Deployed 2026-11-28 |
| An update command for arion-main | `deploy/aws/update.sh` |
| `deploy/aws` README | `deploy/aws/README.md` |
| Scale the node fleet from the analyst's Monitor page | `GET/PUT /arion/fleet`; Monitor page, Node fleet |
| Production `minOrgConfigs` raised from 10 to 30 (coverage of organisational variety, not precision; about 3x the runs per step). See "Notes on fragile organisations" | `deploy/aws/main-setup.sh`, deployed 2026-11-28 |
| Create SimSet page, tab "Spans × layers set" (the single SimSet form is unchanged in its own tab): one C1 gradient ascent SimSet per combination of spans and layers, other settings shared, named "[prefix ·] Span S · Layers L". Combinations above 160 agents are not created; the preview shows agents and database growth per step (about 28 bytes x agents^2 per org config, 210 org configs per step) | analyst `containers/sim-set/create/range`, `functions/structure-range.ts`, deployed 2026-11-30 |
| Step progress: `progress.simSets[].stepProgress` and `GET /progress/sim-set/:id` estimate the current step's share done (expected runs per design point = org configs needed x runs per converged org config, else the minimums), runs left, results per minute over 5 min, time left, and running / waiting / idle. Shown on the SimSet page header (every 30 s while running), per design point in the Org configs tab, in the SimSet list and on the Monitor | server `progress.service.ts`, analyst `widgets/step-progress` |
| SimConfig page: Org config tab (the associated org config's configuration, link to its page) and a Control experiment button for that org config | analyst, `sim-config/:id` |

## Planned: node features

Four phases, each deployable on its own (server and analyst with `deploy/aws/update.sh`; node changes reach the
fleet when instances are replaced: scale to 0 and back, or a new image after step 4.3). Every step lists the packages
it changes and how it is tested. Sizes: S about half a day, M about a day.

Background: a simulation is one CPU-bound loop that blocks the node process's single event loop, so nothing else
(heartbeat, cancellation, commands) can run during a run. Step 1.1 moves simulation into a worker thread, which
steps 1.3, 2.3, 2.4 and 3.1 depend on. Phase 2 is shaped by the 2026-11-28 overload: retries every 2 s from 12
processes, about 850 run tickets that were never completed, and no way to see or stop a stuck process.

### Phase 1: visibility

| Step | Change | Packages | Tests | Size |
|---|---|---|---|---|
| 1.1 Worker thread (**done**) | Simulation runs in a `worker_threads` worker; the main thread talks to the server. Messages: run, progress (every N ticks), result, error, cancel | node | Results identical to in-process runs for the same seeds; cancel stops the worker within a second; a worker crash is reported as a failed run | M |
| 1.2 Process identity (**done**) | Node id `<machine id>:<EC2 instance id or hostname>:<process index>` (pm2 `NODE_APP_INSTANCE`) instead of a random number; the server's node id check already accepts any suffix | node | Id format; ids distinct across pm2 processes | S |
| 1.3 Heartbeat (**done**) | Every 10 s, `POST /arion/node/heartbeat` (node key): state (idle, simulating, posting, backing off, draining), current run and % done, runs completed and failed, average run time, last error, memory, uptime, code version. Stored in a new `node_process` table (one row per process, pruned after a day). The reply carries commands (empty until 3.1) | node, server, db (migration) | Unit: payload, reply handling. e2e: heartbeat stored and updated; unknown key 401; stale rows pruned | M |
| 1.4 Version reporting (**done**) | The node build records its git commit; the server knows the node commit deployed on the main instance (written by `main-setup.sh`) and flags processes running another | node, server, deploy | Version in heartbeat; mismatch flag | S |
| 1.5 Monitor: processes (**done**) | Node fleet panel lists processes under their instance: state, current run with progress bar, last heartbeat (flagged when over 30 s), version flag. Progress tiles add average run time | server (progress), analyst | Unit; smoke route with recorded heartbeats | M |

Done when: the Monitor shows every process of every instance, what it is doing and how far it is, and flags a silent
or outdated process within 30 s.

### Phase 2: robustness

| Step | Change | Packages | Tests | Size |
|---|---|---|---|---|
| 2.1 Backoff with jitter (**done**) | After an error or timeout, wait min(60 s, 2 s x 2^k) x U(0.5, 1.5) before the next request; reset on success | node | Delay sequence; reset; the loop never stops | S |
| 2.2 Run leases (**done**) | `run.leaseExpiresAt` set at dispatch (from the measured run time, at least 10 min) and renewed by heartbeats for the run in progress. `next()` reissues expired runs (same run index, so the same random streams) before creating new ones, so unanswered dispatches no longer pile up; late results are still accepted (idempotent by run id) | server, db (migration) | e2e: expired run reissued with the same seeds; renewed lease kept; dispatched-without-result count stays bounded under client timeouts | M |
| 2.3 Cancellation (**done**) | The heartbeat reply lists runs to stop (sim config converged or failed, SimSet deleted); the node stops the worker and takes the next job | server, node | e2e: converged sim config cancels in-flight runs; node unit: cancel path | S |
| 2.4 Spot drain (**done**) | On EC2 the node polls the instance metadata for the 2-minute interruption notice; on notice it stops taking work, cancels its run, releases the lease (`POST /arion/run/:id/release`) and stays idle until the instance stops (exiting would make pm2 start a process that takes a job it cannot finish). Also fixed: a model warning on every tick (priority tensor saturation) flooded the main thread from the worker and starved heartbeats; the worker now forwards each distinct warning once per run with a repeat count | node, server | Unit with a stub metadata service; e2e: released run is dispatched again at once | S |
| 2.5 Local result buffer (**done**) | A result that cannot be posted is written to disk and posted before new work is taken | node | Unit: buffered across a restart, posted once, removed after success | S |
| 2.6 Self-check (**done**) | A process exits after N consecutive failures or memory above a limit; pm2 restarts it; repeated restarts mark the instance unhealthy so the Auto Scaling group replaces it | node, deploy (permission) | Unit: thresholds | S |

Done when: stopping the server for 5 minutes with nodes running loses no work, the retry rate stays low, and run
tickets without results do not accumulate.

### Phase 3: control from the analyst

| Step | Change | Packages | Tests | Size |
|---|---|---|---|---|
| 3.1 Remote commands (**done**) | Drain, pause, resume, restart, set processes per instance; addressed to a process, an instance or the fleet; queued on the server (`POST/GET /arion/node/command`, tables `node_command`, `node_command_delivery`), delivered in heartbeat replies, resent every 30 s until acknowledged, expire after 10 min; a restart is never redelivered to the process it restarted. Buttons on the Monitor with a command log. Pause lets the run finish; drain cancels and releases it; both hold until resume (a pm2 restart clears the hold) | server, db, node, analyst | e2e: command delivered once and acknowledged; node unit per command | M |
| 3.2 Idle auto-stop (**done**) | Every minute the server checks: fleet above 0, no SimSet that is not completed or failed and no run with a live lease for N minutes (`fleet.idleStopMinutes`, default 15, 0 off) means scale to 0. The Monitor shows the countdown and the last auto-stop | server, analyst | Unit with fake clock and fleet | S |
| 3.3 Fleet size suggestion (**done**) | `progress.outlook`: known outstanding runs (unconverged sim configs of running steps at the typical runs per sim config, plus org configs still to create; later steps not included, so a lower bound), time at the current rate, and instances to finish in 30 min, 1 h, 2 h, 4 h; clicking one fills the fleet size | server (progress), analyst | Unit | S |
| 3.4 Monitor outlook and no-results stop (**built, not deployed**) | The Monitor is the landing page. Four tiles replace the outlook paragraph: work left (sum of the current steps' estimated remaining runs, as on the SimSet pages), rate (results per minute over 15 min and the instances that posted them), time left at that rate, and time with the full fleet (per-instance rate x fleet maximum, capped at the best 15-min rate of the last day when that rate came from at least as many instances). Fleet-size suggestions and the simulation-only run time estimate are gone. A red warning when instances have been up 10 min with no result for 10 min. Auto-stop also scales the fleet to 0 after `fleet.noResultStopMinutes` (default 20, 0 off) with no result and no process simulating, once the oldest instance has been up that long; the status line reads "Auto-stop on · 15 min idle / 20 min no results". Indexes on `run.completedAt`, `run.dispatchedAt` and `(simConfigId, completedAt)` (one migration); the progress query no longer reads every run of every sim config for its last result, and the snapshot is shared for 5 s by concurrent pollers. The Monitor no longer cancels a slow progress request on its next 10 s tick (exhaustMap), which left the page blank once the query took over 10 s | db, server (progress, fleet), analyst | Unit (outlookFrom, fleet no-results stop, outlook functions), e2e progress, smoke fixture | S |
| 3.5 Optimise gains on one org config's matrices (**built, not deployed**) | "Optimise gains" button on the org config page and the sim config page's org config tab opens `/sim-set/create?pinOrgConfig=<id>`: a gradient ascent SimSet that optimises only the influence, judgment and incentive gains, every other setting locked at the org config's value. C1 `matrixSeed` (configurator parameters) fixes the random draws to that org config's, so each design point regenerates its matrices scaled by the gains and needs a single org config (`multipleOrgConfigs` false). `GET /org-config/:id/matrix-pin` gives the seed (the replicate seed under the SimSet's base seed, or an existing `matrixSeed`), the settings and the source SimSet, and refuses (with the reason) org configs without a replicate, not in a SimSet, or whose stored matrices the seed does not reproduce. Defaults: gain ranges from the source SimSet, judgment from 0, incentive up to 0.001 | c1, server, analyst | c1 unit (seed override, scaling incl. 0, one org per point, validation); server e2e (seed, pinned SimSet reproduces the source at x and scales elsewhere, refusals); analyst unit and smoke | M |
| 3.6 Design points page and drivers of performance (**built, not deployed**) | "Design points" in the menu (`/design-point`): every parameter set run to convergence (convergence test) with its org configs' outcomes as shares of the performance ceiling (C1: agents x unit price x ticks): mean share, failing share (below 10%), working share (above 80%), spread. Filters (org configs at least, SimSet), sortable table, CSV export. "Drivers of performance" panel: each variable on its own (slope, Spearman rho, R² or pseudo R², p) and the chosen variables together (weighted least squares or logistic regression on org config counts; coefficients, 95% intervals, p, VIF; optional centred interaction), with warnings for few design points per coefficient, VIF above 10, separation and variables that do not vary or are exact combinations; scatter of the outcome against a variable. `/design-point/:id`: outcomes, histogram of org configs by share, parameters, the SimSets and steps that used it, org configs best first. Server `GET /design-point` and `/design-point/:id`; model presentations gain `performanceCeiling` and `regressors`. Regression module checked against statsmodels and SciPy | pipeline, c1, server, analyst | pipeline and c1 unit; server e2e; analyst unit (regression against reference values, analysis, panel) and smoke on production design points | M |
| 3.7 Main server disk (**done**) | On 2 December 22:52 the 20 GB volume filled (MySQL binary logs 6.0 GB, syslog 2.5 GB, npm cache 1.0 GB); the database stopped, every request got 503 and the no-results auto-stop stopped the fleet. Fixed: binary logs purged and turned off (`skip-log-bin`; backups are nightly dumps), journald capped at 500 MB and no longer forwarded to syslog, npm cache cleared after builds, production logs without per-request verbose and debug lines (about 1.6 GB a day at full fleet), and the Monitor shows the server's free disk with a red warning below 2 GB | server (main-setup.sh, logging, progress), analyst | Unit (disk, log levels), e2e progress, smoke | S |

Done when: a run can be drained, paused and resumed from the Monitor, and a fleet left on with no work stops itself.

### Phase 4: throughput and start-up

| Step | Change | Packages | Tests | Size |
|---|---|---|---|---|
| 4.1 Long polling | `GET /arion/sim-config/next?wait=25`: with no work the server waits up to 25 s, checking every 2 s, before answering empty; idle nodes stop polling every 2 s | server, node | e2e: answers as soon as work appears; empty after the wait | S |
| 4.2 Several runs per request | `GET /arion/sim-config/next-batch?count=k` returns up to k runs; the node keeps a small local queue sized to its processes | server, node | e2e: k distinct run tickets; leases per run | S |
| 4.3 Prebuilt node image (**code done**, not applied: template change, bake and `NodeImage` pending; see `deploy/aws/README.md`. Measured boot to work without an image: 2 min 17 s) | `deploy/aws/bake-node-image.sh` makes an image from a ready node and points the launch template at it (template parameter `NodeImage`, default the plain Ubuntu image); node setup skips installing and building when its image already has the deployed commit | deploy, template | New instance takes work within about 1 minute; falls back to a full build on a commit change | M |

Done when: a node takes work within about a minute of launch, and an idle fleet makes about one request per process
every 25 s.

### Order

Phase 1 first (1.1 is the foundation), then phase 2, then 3.2 on its own (small, cost guard), then the rest of
phase 3 and phase 4. The plan absorbs two formerly parked items: the prebuilt node image (4.3) and scaling on
outstanding work (3.2, 3.3).

## Planned: SimSet views

Two analyst features found on SimSet 5 (gradient ascent, 27 steps, 2026-11-28). They share step V0 (data shaping)
and can ship together with `deploy/aws/update.sh`.

How the data is shaped (SimSet 5):

| Level | What it is | SimSet 5 |
|---|---|---|
| Step (optimiser state) | One gradient ascent iteration | 27 |
| Design point (convergence test) | One set of configurator parameters: the centre `x` or a perturbed point for one parameter | 6 to 7 per step |
| Replicate (org config) | One organisation generated from a design point's parameters | 10 to 23 per design point |
| Sim config | The runs of one replicate | 10 runs each; 7 replicates in step 0 ran to the 1,000-run cap |

### Feature A: Org configs tab, percentiles

Findings (`org-config-table.component.ts`, `computePercentiles`):

| # | Problem | Effect on SimSet 5 |
|---|---|---|
| A-i | Ranks replicates, not design points: every org config in the step is one entry, so the 6 to 7 designs the optimiser compares are mixed with their own structural noise | 60 to 138 rows per step, each with its own percentile |
| A-ii | Ties take the top rank (`<=`): replicates with identical averages (common random numbers across design points) all get the highest percentile of the tie | Step 26: 10 rows at 100%, 9 at 50%, 9 at 30% |
| A-iii | Scale is per step and ignores magnitude: each step spans 1% to 100% whatever the spread | Step 26 spread 38,355.6 to 38,365.2 (0.025%) is shown as 2% to 100% |
| A-iv | Non-converged replicates are ranked like the rest and dominate the histogram | Step 0: 7 replicates at the run cap with averages 1,090 to 31,388 against about 38,200 |
| A-v | The hash shown is a 32-bit hash of the whole generated org config, so replicates of one design point look unrelated; the design point's own hash (`configuratorParams.hash`) is not shown | Design points cannot be recognised in the table |
| A-vi | `sim-set-org-config-container` maps `avgPerformance \|\| null`, turning a 0 average into "no data" (the view container uses `??`) | Latent |

Plan:

| Step | Change | Packages | Tests | Size |
|---|---|---|---|---|
| V0 Shared shaping (**done**) | One function builds Step, Design point, Replicate from `getSimSet$` (removes the two copies in the sim-set containers; uses `??`). A design point carries its role from `optimiserData.dataPoints` (`x`, or the perturbed parameter id and direction), mean, standard error, replicate count, run count, converged | analyst | Unit on a recorded SimSet 5 payload: counts per level, roles, 0 kept | S |
| A1 Group by design point (**done**) | Rows per step are design points (role, design hash, mean, standard error, replicates, runs, state); replicates fold out under each design point | analyst | Unit; e2e fixture with a gradient step | M |
| A2 Replace the percentile (**done**) | Main column: difference from the step's centre `x`, absolute and %, with its standard error and a marker when above 2 standard errors (what the optimiser acts on). Optional percentile of a design point among all design points of the SimSet, mid-rank for ties ((rank - 0.5) / n), shown only for n of at least 5 | analyst | Unit: ties, single entry, nulls, zero, negative values | S |
| A3 Replicate view (**done**) | Inside a design point: each replicate's mean, standard error, runs; a replicate at the run cap is flagged "not converged" and left out of the design point's percentile and histogram (counted separately) | analyst | Unit: cap detection from `convergenceTest` limits | S |
| A4 Histogram (**done**) | Plots design point means of the selected step (default: latest), with non-converged replicates listed beside it, not plotted | analyst | Unit: bins exclude flagged values | S |

Done when: a step reads as its 6 to 7 design points, the centre is marked, each other point shows how far it is from
the centre and whether that difference is above noise, and ties and non-converged replicates no longer distort ranks.

### Feature B: Summary tab, readable presentation

Today: a Parameter/Value table with ids, class names (`C1GradientAscentOptimiser`), `currentOptimiserStateId` and the
optimiser parameters as raw JSON (13 parameter-space entries on one line). Nothing says what was found.

Proposed layout, top to bottom:

| Section | Content (SimSet 5 values as the example) |
|---|---|
| Header | Description; state badge (Completed); model C1, gradient ascent, base configurator; started, finished, elapsed; steps run (27 of at most 1,000) |
| Outcome | Best performance and the step it was reached; change from step 0's centre (absolute and %); why it stopped (tolerance 0.1% met, iteration limit, or parameters at bounds); a small line chart of the centre's performance by step |
| Parameters found | Table of the optimised parameters: name, start value, final value, change, range, at bound marker. Example: incentive gain 1.98e-5 to 1.00e-4 (at the upper bound) |
| Fixed settings | Two-column list in plain words: spans 3, layers 2, graph top-down, action state probability 0.85, influence init purposeful, judgment init random, incentive init purposeful, board control step off, unit price 1, unit payroll 1 |
| Optimiser settings | Learning rate 0.001; tolerance 0.1%; maximum step 5% of range; at most 1,000 iterations; start random; derivative step per parameter |
| Simulation settings | 100 days per run; seed 1136049323; random streams random |
| Technical | Ids and class names (SimSet id, current state link, optimiser class), folded by default |

Polymorphism: the layout above is the C1 gradient ascent case. Other models (C2, C3 and later) have different parameter
spaces, outcomes and diagnostics, and other optimisers (control experiment, future ones) have different notions of
"result", so the tab is not one template:

- The Summary tab is a host that picks a summary component by model and optimiser (registry keyed on `modelName` and
  `optimiserName`, with a generic fallback that shows the header, the settings sections and the technical section).
- Each model package supplies its presentation metadata (parameter labels, units, formats, grouping of fixed
  settings, which outputs make up the outcome); the analyst supplies the components. An optimiser supplies the outcome
  block (gradient ascent: improvement and stop reason; control experiment: paired difference).
- Shared pieces (header, settings table, parameters-found table, performance chart) are reusable building blocks, so a
  new model adds metadata and at most one component, not a new page.

Plan:

| Step | Change | Packages | Tests | Size |
|---|---|---|---|---|
| B0 Summary host and registry (**done**) | Summary tab becomes a host resolving `(modelName, optimiserName)` to a summary component, with the generic fallback; shared building blocks extracted | analyst, pipeline (metadata interface) | Unit: resolution and fallback for an unknown model | S |
| B1 Parameter labels (**done**) | Human-readable names, units and number formats for C1 parameter ids (`gains.incentive`: "Incentive gain", scientific to 3 significant figures; `spans`: "Span of control"), exported by c1 beside the parameter space through the B0 metadata interface (each model package supplies its own) so the analyst does not hard-code them; unknown ids fall back to the id | c1, analyst | Unit: every C1 parameter-space id has a label | S |
| B2 Outcome block (**done**) | From V0: step 0 and latest centre performance, best step, change, stop reason (from the last state: converged, iteration limit, all optimised parameters at bounds), performance-by-step line chart | analyst | Unit: stop reasons on fixtures; e2e smoke on the Summary tab | M |
| B3 Parameters found (**done**) | Start and final values of each optimised parameter from the first and last state's `x`, with range and at-bound marker | analyst | Unit: bound detection, formatting | S |
| B4 Settings sections (**done**) | Fixed, optimiser and simulation settings rendered from `optimiserParams` and `simConfigParams` with B1 labels; raw JSON and ids in a folded Technical section | analyst | Unit: every parameter-space entry appears once, in fixed or optimised | S |
| B5 Control experiments (**done**) | The same layout for control experiment SimSets: outcome is the paired difference (test minus control) with its standard error, from the existing result component | analyst | e2e smoke on an experiment fixture | S |

Done when: someone who did not set up the SimSet can tell from the Summary tab what was optimised, what was found,
how much it improved, and why it stopped, without reading JSON.

### Order

V0 first, then A1 to A4 (the percentile problem misleads today), then B0 to B5.

Implementation notes: shaping in `analyst/functions/sim-set-shape.ts` (design points matched to the optimiser's data
points by configurator hash; paired differences with c1's `pairedDifference`; replicates at the 1,000-run cap left out
of means); summary logic in `analyst/functions/summary.ts`; presentation interface `ModelPresentation` in pipeline,
`C1Presentation` in c1, registry in `analyst/functions/presentation.ts`. The generic org config table (other pages)
now uses mid-rank percentiles, none below 5 entries. Test fixture: SimSet 5 steps 0, 1 and 26.

## Planned: analyst speed (2026-11-30)

The SimSet page loaded `GET /sim-set/:id`: every step, design point, sim config and org config with its agent tensors
(SimSet 5: 7.2 MB; the tensors grow with agents squared), uncompressed, every 60 s, also for finished SimSets.

| Step | Change | Status |
|---|---|---|
| 0 Measure | Endpoint times and sizes on arion-main, slow query log, CPU credits | Open (needs the AWS connector) |
| 1 Compress | nginx gzip for JSON, scripts and CSS (`deploy/aws/main-setup.sh`) | **done** |
| 2 Slim SimSet endpoint | `GET /sim-set/:id/summary`: the same shape without org config tensors, built with plain queries; the SimSet page, its org config page, clone and "run again" use it | **done** |
| 3 Refresh only on change | `GET /sim-set/:id/version`; the page polls the version every minute only while the SimSet runs and reloads only when it changed; finished SimSets are not polled | **done** |
| 4 Cache | Summaries cached by version (16 SimSets): a finished SimSet is built once | **done** |
| 5 Lean results | `GET /sim-config/:id/result` without agent states, priority tensors, plant, board and the sim config and org config; `?full=true` for the complete results | **done** |
| 6 Database | Indexes on hot paths; stored last-result time for the Monitor | Open |
| 7 Instance | Unlimited burst or a non-burstable instance, if step 0 shows CPU limits | Open |

`GET /sim-set/:id` is unchanged for other clients. Deployed 2026-11-30, measured on arion-main:

| Request | Before | After |
|---|---|---|
| SimSet 7 | 58.2 MB, 16.1 s | 724 KB, 0.048 s (0.013 s cached); 71 KB through nginx gzip |
| SimSet 5 | 7.2 MB, 1.9 s | 1.07 MB, 0.13 s; 94 KB gzipped |
| Polling a running SimSet | full reload every 60 s | 240-byte version check; none when finished |

## Parked

| # | Item |
|---|---|
| 1 | Merge `claude/aethon-arion-analysis-sr1ra4` into `main` in all 7 repos |
| 2 | Lock `db:reset` in production |
| 3 | SSH from your laptop (`SshCidr`) or Tailscale SSH |
| 4 | Stop arion-main when idle |
| 5 | In-app login for the analyst |
| 6 | Analyst lint: 43 old findings |
| 7 | Home setup on the Mac minis |
| 8 | Stopping rule based on the precision of differences, with the optimiser requesting more data |

### Notes on parked item 8

Convergence tests stop when each design's own mean is known to within a percentage of itself (`orgConfigConvergenceMargin`).
With performance around 38,000 and run-to-run spread around 3.6, that is met at `minOrgConfigs`, so the optimiser compares
designs with too few replicates to resolve differences of about 1 point (SimSet 2: purposeful vs random influence, +0.5 to
+1.9 with standard errors of 1 to 11; never above two standard errors). Proposed design: the optimiser classifies each
comparison as clearly better, clearly not worth it (below a minimum meaningful improvement) or undecided, and asks the
server for more paired replicates for undecided comparisons only (new `requiredOrgConfigs` on `convergence_test`), until
decided or `maxOrgConfigs`. Related: `gains.influence` `derivativeStepSize` 3e-6 produces identical outcomes under common
random numbers (gradient exactly 0); a larger step would give it a signal.

Evidence from SimConfig 4310 (SimSet 5, step 3): converged at the minimum 10 runs; mean 124,271, run-to-run standard
deviation 45, standard error 14 (0.012% of the mean) against a margin of 1% of the mean (about 1,243). The rule is met
roughly 90 times over at the first check, so "converged" says the mean is precise relative to its size, not that the
distribution is resolved: 10 to 15 runs give a ragged histogram. Item 8 should also cover the histogram view (show the
mean with its confidence interval, and the run count, rather than implying a resolved distribution from 10 runs).

### Notes on fragile organisations (2026-11-28)

Check of all production SimSets (6,448 sim configs, 100,909 runs in sim configs below the run cap):

| Finding | Detail |
|---|---|
| Fragile (bimodal) organisations | Only SimSet 5, step 0: replicates 4 and 11 (12 sim configs at the 1,000-run cap), plus sim configs 1723 and 1730 whose late results include collapses (1,760 and 5,764) not counted in their statistics |
| Dependence on the gains | The same replicates are stable from step 1 (gains moved): fragility belongs to a region of gain space (judgment 9.0e-5, incentive 2.0e-5), not to the organisations alone |
| Larger organisations | SimSets 6 and 7 (13 and 40 agents): none in 230 design points |
| Everything else | Run-to-run spread at most 1.15% of the mean (typically 0.04%) |

Why 10 organisations per design point was raised to 30: replicate k is seeded by its index, so a SimSet sees the same
organisations at every design point and step. With 10, a 10% fragile share is missed 35% of the time and an unseen
share of up to 26% cannot be ruled out (95%); with 30, missed 4% of the time, bound 9.5%. Precision was already
ample (design point standard error about 1, paired differences ±0.04 to 0.2 late in SimSet 5).

Not addressed by the change (parked item 8 and its notes):

- Late results are stored but excluded from a sim config's statistics, so collapses arriving after convergence are
  invisible (sim configs 1723, 1730).
- The 5% org config margin is met at the minimum, so organisations beyond it are added only once fragility shows.
- The set of organisations is fixed for the whole optimisation (larger now, still fixed).
- The analyst flags fragility only through the run cap; a bimodal sim config that converged is not flagged.

