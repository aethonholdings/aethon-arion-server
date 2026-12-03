import { Injectable } from "@nestjs/common";
import { DataSource } from "typeorm";
import { States } from "aethon-arion-pipeline";
import { NotFoundException } from "@nestjs/common";
import * as fs from "fs";
import { ProgressDiskDTO, ProgressDTO, ProgressNodeDTO, ProgressOutlookDTO, ProgressProcessDTO, ProgressSimSetDTO, StepProgressDTO } from "./progress.dto";
import environment from "../../../../../env/environment";

/** Seconds without a heartbeat after which a process counts as silent. */
export const SILENT_AFTER_SECONDS = 30;

/** Minutes over which node activity and throughput are measured. */
export const ACTIVITY_WINDOW_MINUTES = 5;

const num = (value: any): number => Number(value ?? 0);
const iso = (value: any): string | null => (value ? new Date(value).toISOString() : null);

/** Rows of the step progress query: one per design point (convergence test) of a step. */
export interface DesignPointRow {
    ct: any;
    converged: any;
    orgConfigCount: any;
    requiredOrgConfigs: any;
    runs: any;
    convergedRuns: any;
}

/**
 * Estimated progress of a step's design points. A converged design point is done. For the others the expected runs
 * come from the step's converged design points when there are any (they ran the same model at nearby settings, so
 * their totals are the best evidence: the average of their runs, and at least their average org configs times runs
 * per org config); otherwise from the minimums (org configs needed x runs per converged org config, else the
 * minimum runs). The share done is runs / expected runs, at most 0.99 until converged.
 */
export function estimateDesignPoints(
    rows: DesignPointRow[],
    limits: { minOrgConfigs: number; minSimRuns: number; maxOrgConfigs: number; maxSimRuns: number }
): { convergenceTestId: number; converged: boolean; fraction: number; runs: number; expectedRuns: number; orgConfigs: number; worst: number }[] {
    const n = (v: any) => Number(v ?? 0);
    const done = rows.filter((r) => n(r.converged) === 1);
    const siblingRuns = done.length > 0 ? done.reduce((sum, r) => sum + n(r.runs), 0) / done.length : null;
    return rows.map((p) => {
        const converged = n(p.converged) === 1;
        const orgConfigs = n(p.orgConfigCount);
        const runs = n(p.runs);
        let expected: number;
        if (converged) expected = runs;
        else if (siblingRuns !== null) expected = Math.max(runs, Math.round(siblingRuns));
        else {
            const needed = Math.max(limits.minOrgConfigs, orgConfigs, n(p.requiredOrgConfigs));
            const perOrg = p.convergedRuns === null || p.convergedRuns === undefined ? limits.minSimRuns : Math.max(limits.minSimRuns, n(p.convergedRuns));
            expected = Math.max(runs, Math.round(needed * perOrg));
        }
        return {
            convergenceTestId: n(p.ct),
            converged,
            fraction: converged ? 1 : expected > 0 ? Math.min(0.99, runs / expected) : 0,
            runs,
            expectedRuns: expected,
            orgConfigs,
            worst: converged ? 0 : Math.max(0, limits.maxOrgConfigs * limits.maxSimRuns - runs)
        };
    });
}

/** Free disk below which the Monitor warns (a full disk stops the database, and with it every node). */
export const DISK_WARN_BELOW_BYTES = 2 * 1024 ** 3;

/** The file system holding the given path: free and total bytes, or null when it cannot be read. */
export function diskOf(path: string = "/", statfs: (p: string) => { bavail: number | bigint; blocks: number | bigint; bsize: number | bigint } = fs.statfsSync as any): ProgressDiskDTO | null {
    try {
        const s = statfs(path);
        const size = Number(s.bsize);
        return { freeBytes: Number(s.bavail) * size, totalBytes: Number(s.blocks) * size, warnBelowBytes: DISK_WARN_BELOW_BYTES };
    } catch {
        return null;
    }
}

/** How long a progress snapshot is reused (the Monitor polls every 10 s; the SimSet list too). */
export const PROGRESS_CACHE_MS = 5000;

/** Minutes over which the Monitor's outlook measures the result rate. */
export const OUTLOOK_WINDOW_MINUTES = 15;

/**
 * The outlook from the current steps' remaining work and the measured result rate: minutes to finish at that rate,
 * and the per-instance rate (the analyst scales it to the fleet maximum).
 */
export function outlookFrom(
    remainingRuns: number,
    rate: { results: number; instances: number; windowMinutes: number },
    best: { results: number; instances: number } | null
): ProgressOutlookDTO {
    const perMinute = rate.windowMinutes > 0 ? rate.results / rate.windowMinutes : 0;
    const round1 = (v: number) => Math.round(v * 10) / 10;
    return {
        remainingRuns,
        windowMinutes: rate.windowMinutes,
        resultsPerMinute: round1(perMinute),
        instances: rate.instances,
        resultsPerInstanceMinute: rate.instances > 0 ? round1(perMinute / rate.instances) : null,
        minutesAtCurrentRate: perMinute > 0 && remainingRuns > 0 ? Math.max(1, Math.round(remainingRuns / perMinute)) : null,
        bestResultsPerMinute: best && best.results > 0 ? round1(best.results / rate.windowMinutes) : null,
        bestInstances: best && best.results > 0 ? best.instances : null
    };
}

/** A read-only snapshot of the work in progress: nodes, throughput and SimSet convergence, for monitoring. */
@Injectable()
export class ProgressService {
    private _expectedVersion: string | null = environment().nodes?.expectedVersion ?? null;
    private _minSimRuns: number = environment().options.minSimRuns ?? 3;
    private _minOrgConfigs: number = environment().options.minOrgConfigs ?? 3;
    private _maxOrgConfigs: number = environment().options.maxOrgConfigs ?? 200;
    private _maxSimRuns: number = environment().options.maxSimRuns ?? 1000;

    /** The last snapshot and the one being built: callers within PROGRESS_CACHE_MS share one, concurrent callers one build. */
    private _cached: { at: number; value: ProgressDTO } | null = null;
    private _building: Promise<ProgressDTO> | null = null;
    private _cacheMs: number = PROGRESS_CACHE_MS;
    /** Best result rate seen (results and instances per OUTLOOK_WINDOW_MINUTES window), by time seen, over the last day. */
    private _rates: { at: number; results: number; instances: number }[] = [];

    constructor(private dataSource: DataSource) {}

    /** The progress snapshot, at most PROGRESS_CACHE_MS old; one database build at a time however many pages poll. */
    async get(now: number = Date.now()): Promise<ProgressDTO> {
        if (this._cached && now - this._cached.at < this._cacheMs) return this._cached.value;
        if (!this._building) {
            this._building = this.build()
                .then((value) => {
                    this._cached = { at: Date.now(), value };
                    return value;
                })
                .finally(() => (this._building = null));
        }
        return this._building;
    }

    /** Sets how long a snapshot is reused (tests use 0). */
    setCacheMs(ms: number): void {
        this._cacheMs = ms;
        this._cached = null;
    }

    /** Builds a progress snapshot from the database (see get). */
    async build(): Promise<ProgressDTO> {
        const w = ACTIVITY_WINDOW_MINUTES;
        const q = (sql: string, params: any[] = []) => this.dataSource.query(sql, params);
        const [[activity], [hour], [inFlight], instances, nodes, simSets, processRows, [last]] = await Promise.all([
            // each count on its own index range (run.dispatchedAt, run.completedAt); a failed run was dispatched within the hour
            q(
                `SELECT (SELECT COUNT(*) FROM run WHERE dispatchedAt > NOW() - INTERVAL ? MINUTE) AS dispatched,
                        (SELECT COUNT(*) FROM run WHERE completedAt > NOW() - INTERVAL ? MINUTE) AS results,
                        (SELECT COUNT(*) FROM run WHERE dispatchedAt > NOW() - INTERVAL 1 HOUR AND failedAt > NOW() - INTERVAL ? MINUTE) AS failed`,
                [w, w, w]
            ),
            q(`SELECT COUNT(*) AS n FROM run WHERE completedAt > NOW() - INTERVAL 1 HOUR`),
            q(
                `SELECT COUNT(*) AS n FROM run
                 WHERE dispatchedAt > NOW() - INTERVAL 30 MINUTE AND resultId IS NULL AND failedAt IS NULL`
            ),
            // node processes active in the window, with the machine id they belong to (before the ':')
            q(
                `SELECT SUBSTRING_INDEX(nodeId, ':', 1) AS machine, COUNT(DISTINCT nodeId) AS instances,
                        SUM(completedAt > NOW() - INTERVAL ? MINUTE) AS results
                 FROM run WHERE dispatchedAt > NOW() - INTERVAL ? MINUTE GROUP BY machine`,
                [w, w]
            ),
            q(
                `SELECT id, hostname, lastSeenAt, revokedAt, lastSeenAt > NOW() - INTERVAL ? MINUTE AS active
                 FROM authorised_node ORDER BY lastSeenAt DESC`,
                [w]
            ),
            q(
                `SELECT s.id, s.description, s.state, s.currentOptimiserStateId,
                        JSON_EXTRACT(s.optimiserParams, '$.iterations.max') AS maxSteps, cur.stepCount AS currentStepCount,
                        (SELECT COUNT(*) FROM optimiser_state o WHERE o.simSetId = s.id) AS steps,
                        cur.status AS currentStepStatus, cur.percentComplete AS currentStepPercentComplete
                 FROM sim_set s LEFT JOIN optimiser_state cur ON cur.id = s.currentOptimiserStateId
                 WHERE s.state NOT IN (?, ?)
                    OR EXISTS (SELECT 1 FROM optimiser_state o WHERE o.simSetId = s.id AND o.end > NOW() - INTERVAL 1 DAY)
                 ORDER BY s.id DESC`,
                [States.COMPLETED, States.FAILED]
            ),
            q(
                `SELECT *, TIMESTAMPDIFF(SECOND, lastHeartbeatAt, NOW()) AS age FROM node_process
                 WHERE lastHeartbeatAt > NOW() - INTERVAL 1 HOUR ORDER BY instance, id`
            ),
            q(`SELECT MAX(completedAt) AS at FROM run`)
        ]);
        const processes: ProgressProcessDTO[] = processRows.map((p: any) => ({
            id: p.id,
            machineId: p.machineId,
            instance: p.instance ?? null,
            state: p.state,
            runId: p.runId === null ? null : num(p.runId),
            simConfigId: p.simConfigId === null ? null : num(p.simConfigId),
            clockTick: p.clockTick === null ? null : num(p.clockTick),
            totalClockTicks: p.totalClockTicks === null ? null : num(p.totalClockTicks),
            runStartedAt: iso(p.runStartedAt),
            completedRuns: num(p.completedRuns),
            failedRuns: num(p.failedRuns),
            averageRunMs: p.averageRunMs === null ? null : num(p.averageRunMs),
            lastError: p.lastError ?? null,
            memoryMb: p.memoryMb === null ? null : num(p.memoryMb),
            version: p.version ?? null,
            lastHeartbeatAt: iso(p.lastHeartbeatAt) as string,
            silent: num(p.age) > SILENT_AFTER_SECONDS,
            outdated: !!this._expectedVersion && !!p.version && p.version !== this._expectedVersion
        }));
        // average run time across processes, weighted by their completed runs
        const timed = processes.filter((p) => p.averageRunMs !== null && p.completedRuns > 0);
        const weight = timed.reduce((sum, p) => sum + p.completedRuns, 0);
        const averageRunMs = weight > 0 ? Math.round(timed.reduce((sum, p) => sum + (p.averageRunMs as number) * p.completedRuns, 0) / weight) : null;

        const ids: number[] = simSets.map((s: any) => num(s.id));
        const counts: { [id: number]: any } = {};
        if (ids.length > 0) {
            // each simConfig once per SimSet (a convergence test can serve several optimiser states)
            const rows = await q(
                `SELECT t.simSetId, COUNT(*) AS total, SUM(t.converged = 1) AS converged,
                        SUM(t.state = ?) AS running, SUM(t.state = ?) AS failed, SUM(t.runCount) AS results,
                        MAX(t.lastResultAt) AS lastResultAt
                 FROM (SELECT DISTINCT o.simSetId, sc.id, sc.converged, sc.state, sc.runCount,
                              (SELECT MAX(r.completedAt) FROM run r WHERE r.simConfigId = sc.id) AS lastResultAt
                       FROM optimiser_state o
                       JOIN optimiser_state_convergence_tests_convergence_test l ON l.optimiserStateId = o.id
                       JOIN sim_config sc ON sc.convergenceTestId = l.convergenceTestId
                       WHERE o.simSetId IN (?)) t
                 GROUP BY t.simSetId`,
                [States.RUNNING, States.FAILED, ids]
            );
            for (const row of rows) counts[num(row.simSetId)] = row;
        }

        const byMachine: { [machine: string]: any } = {};
        for (const row of instances) byMachine[row.machine] = row;
        const nodeRows: ProgressNodeDTO[] = nodes.map((n: any) => ({
            id: n.id,
            hostname: n.hostname ?? null,
            lastSeenAt: iso(n.lastSeenAt),
            active: num(n.active) === 1 && !n.revokedAt,
            instances: num(byMachine[n.id]?.instances),
            results: num(byMachine[n.id]?.results),
            revoked: !!n.revokedAt
        }));

        const results = num(activity?.results);
        const stepProgress = await this.stepProgress(simSets);
        const outlook = await this.outlook(simSets, stepProgress);
        return {
            generatedAt: new Date().toISOString(),
            activity: {
                windowMinutes: w,
                dispatchedRuns: num(activity?.dispatched),
                results,
                failedRuns: num(activity?.failed),
                resultsPerMinute: Math.round((results / w) * 10) / 10,
                resultsLastHour: num(hour?.n),
                inFlightRuns: num(inFlight?.n),
                activeInstances: instances.reduce((sum: number, row: any) => sum + num(row.instances), 0),
                averageRunMs,
                lastResultAt: iso(last?.at)
            },
            nodes: nodeRows,
            processes,
            expectedNodeVersion: this._expectedVersion,
            simSets: simSets.map(
                (s: any): ProgressSimSetDTO => ({
                    id: num(s.id),
                    description: s.description,
                    state: s.state,
                    steps: num(s.steps),
                    currentStepId: s.currentOptimiserStateId ? num(s.currentOptimiserStateId) : null,
                    currentStepStatus: s.currentStepStatus ?? null,
                    currentStepPercentComplete: s.currentStepPercentComplete === null || s.currentStepPercentComplete === undefined ? null : num(s.currentStepPercentComplete),
                    simConfigs: num(counts[num(s.id)]?.total),
                    convergedSimConfigs: num(counts[num(s.id)]?.converged),
                    runningSimConfigs: num(counts[num(s.id)]?.running),
                    failedSimConfigs: num(counts[num(s.id)]?.failed),
                    results: num(counts[num(s.id)]?.results),
                    lastResultAt: iso(counts[num(s.id)]?.lastResultAt),
                    stepProgress: stepProgress.get(num(s.id)) ?? null
                })
            ),
            outlook,
            disk: diskOf("/")
        };
    }

    /** Step progress of one SimSet (its page). */
    async simSetStep(id: number): Promise<StepProgressDTO | null> {
        const rows = await this.dataSource.query(
            `SELECT s.id, s.state, s.currentOptimiserStateId, JSON_EXTRACT(s.optimiserParams, '$.iterations.max') AS maxSteps,
                    cur.stepCount AS currentStepCount, cur.status AS currentStepStatus
             FROM sim_set s LEFT JOIN optimiser_state cur ON cur.id = s.currentOptimiserStateId WHERE s.id = ?`,
            [id]
        );
        if (rows.length === 0) throw new NotFoundException(`SimSet ${id} not found`);
        // "waiting" needs to know whether any other SimSet is receiving results
        const [busy] = await this.dataSource.query(`SELECT COUNT(*) AS n FROM run WHERE completedAt > NOW() - INTERVAL 5 MINUTE`);
        return (await this.stepProgress(rows, num(busy?.n) > 0)).get(id) ?? null;
    }

    /**
     * Estimated progress of each SimSet's current step (see StepProgressDTO). `anyActivity` (any results in the last
     * 5 minutes, fleet wide) tells "waiting" from "idle"; by default it is taken from these SimSets' own rates.
     */
    async stepProgress(simSets: any[], anyActivity?: boolean): Promise<Map<number, StepProgressDTO>> {
        const result = new Map<number, StepProgressDTO>();
        const byState = new Map<number, any>();
        for (const s of simSets) if (s.currentOptimiserStateId) byState.set(num(s.currentOptimiserStateId), s);
        const stateIds = [...byState.keys()];
        if (stateIds.length === 0) return result;
        const q = (sql: string, params: any[] = []) => this.dataSource.query(sql, params);
        const [points, rates] = await Promise.all([
            q(
                `SELECT l.optimiserStateId AS stateId, ct.id AS ct, ct.converged, ct.orgConfigCount, ct.requiredOrgConfigs,
                        COUNT(sc.id) AS simConfigs, COALESCE(SUM(sc.runCount), 0) AS runs,
                        AVG(CASE WHEN sc.converged = 1 THEN sc.runCount END) AS convergedRuns
                 FROM optimiser_state_convergence_tests_convergence_test l
                 JOIN convergence_test ct ON ct.id = l.convergenceTestId
                 LEFT JOIN sim_config sc ON sc.convergenceTestId = ct.id
                 WHERE l.optimiserStateId IN (?)
                 GROUP BY l.optimiserStateId, ct.id ORDER BY ct.id`,
                [stateIds]
            ),
            q(
                `SELECT l.optimiserStateId AS stateId, COUNT(*) AS n
                 FROM run r JOIN sim_config sc ON sc.id = r.simConfigId
                 JOIN optimiser_state_convergence_tests_convergence_test l ON l.convergenceTestId = sc.convergenceTestId
                 WHERE l.optimiserStateId IN (?) AND r.completedAt > NOW() - INTERVAL ? MINUTE
                 GROUP BY l.optimiserStateId`,
                [stateIds, ACTIVITY_WINDOW_MINUTES]
            )
        ]);
        const rateByState = new Map<number, number>(rates.map((r: any) => [num(r.stateId), num(r.n) / ACTIVITY_WINDOW_MINUTES]));
        const active = anyActivity ?? [...rateByState.values()].some((v) => v > 0);
        for (const [stateId, simSet] of byState) {
            const own = points.filter((p: any) => num(p.stateId) === stateId);
            const pointProgress = estimateDesignPoints(own, {
                minOrgConfigs: this._minOrgConfigs,
                minSimRuns: this._minSimRuns,
                maxOrgConfigs: this._maxOrgConfigs,
                maxSimRuns: this._maxSimRuns
            });
            const remainingRuns = pointProgress.reduce((sum: number, p: any) => sum + (p.converged ? 0 : Math.max(0, p.expectedRuns - p.runs)), 0);
            const resultsPerMinute = Math.round((rateByState.get(stateId) ?? 0) * 10) / 10;
            const finished = simSet.state === States.COMPLETED || simSet.state === States.FAILED;
            const unconverged = pointProgress.some((p: any) => !p.converged);
            const status = finished
                ? simSet.state
                : resultsPerMinute > 0
                  ? "running"
                  : !unconverged && pointProgress.length > 0
                    ? "pending"
                    : active
                      ? "waiting"
                      : "idle";
            result.set(num(simSet.id), {
                stepCount: num(simSet.currentStepCount),
                maxSteps: simSet.maxSteps === null || simSet.maxSteps === undefined ? null : num(simSet.maxSteps),
                designPoints: pointProgress.length,
                convergedDesignPoints: pointProgress.filter((p: any) => p.converged).length,
                fraction: pointProgress.length > 0 ? pointProgress.reduce((sum: number, p: any) => sum + p.fraction, 0) / pointProgress.length : 0,
                remainingRuns,
                results: pointProgress.reduce((sum: number, p: any) => sum + p.runs, 0),
                maxOrgConfigs: this._maxOrgConfigs,
                worstCaseRuns: pointProgress.reduce((sum: number, p: any) => sum + p.worst, 0),
                resultsPerMinute,
                etaMinutes: resultsPerMinute > 0 && remainingRuns > 0 ? Math.max(1, Math.round(remainingRuns / resultsPerMinute)) : null,
                status,
                points: pointProgress.map(({ worst, ...p }: any) => p)
            });
        }
        return result;
    }

    /**
     * The current steps' remaining work (the sum the SimSet pages show; later steps are not known yet) and the result
     * rate over the last OUTLOOK_WINDOW_MINUTES, with the instances that produced it and the best such rate of the
     * last day (see bestRate; the analyst caps its full-fleet estimate there when it came from at least as many instances).
     */
    /**
     * Records the current window's rate and returns the best of the last day (kept in memory, so it starts again
     * after a server restart; scanning a day of runs for it took about a second per request).
     */
    bestRate(current: { results: number; instances: number }, now: number = Date.now()): { results: number; instances: number } | null {
        this._rates = this._rates.filter((r) => now - r.at < 24 * 3600000);
        if (current.results > 0) this._rates.push({ at: now, ...current });
        const best = this._rates.reduce<{ results: number; instances: number } | null>((b, r) => (!b || r.results > b.results ? r : b), null);
        return best ? { results: best.results, instances: best.instances } : null;
    }

    async outlook(simSets: any[], stepProgress: Map<number, StepProgressDTO>): Promise<ProgressOutlookDTO> {
        const w = OUTLOOK_WINDOW_MINUTES;
        const remainingRuns = simSets
            .filter((s: any) => s.state !== States.COMPLETED && s.state !== States.FAILED)
            .reduce((sum: number, s: any) => sum + (stepProgress.get(num(s.id))?.remainingRuns ?? 0), 0);
        const q = (sql: string, params: any[] = []) => this.dataSource.query(sql, params);
        // fleet instance = "<machine id>:<instance>" (node ids are "<machine id>:<instance>:<process index>")
        const [rate] = await q(
            `SELECT COUNT(*) AS results, COUNT(DISTINCT SUBSTRING_INDEX(nodeId, ':', 2)) AS instances
             FROM run WHERE completedAt > NOW() - INTERVAL ? MINUTE`,
            [w]
        );
        const current = { results: num(rate?.results), instances: num(rate?.instances) };
        return outlookFrom(remainingRuns, { ...current, windowMinutes: w }, this.bestRate(current));
    }
}
