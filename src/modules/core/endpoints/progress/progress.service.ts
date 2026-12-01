import { Injectable } from "@nestjs/common";
import { DataSource } from "typeorm";
import { States } from "aethon-arion-pipeline";
import { NotFoundException } from "@nestjs/common";
import { ProgressDTO, ProgressNodeDTO, ProgressOutlookDTO, ProgressProcessDTO, ProgressSimSetDTO, StepProgressDTO } from "./progress.dto";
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

/** Finish times (minutes) the Monitor suggests fleet sizes for. */
export const FINISH_TARGETS_MINUTES = [30, 60, 120, 240];

/** A read-only snapshot of the work in progress: nodes, throughput and SimSet convergence, for monitoring. */
@Injectable()
export class ProgressService {
    private _expectedVersion: string | null = environment().nodes?.expectedVersion ?? null;
    private _minSimRuns: number = environment().options.minSimRuns ?? 3;
    private _minOrgConfigs: number = environment().options.minOrgConfigs ?? 3;
    private _maxOrgConfigs: number = environment().options.maxOrgConfigs ?? 200;
    private _maxSimRuns: number = environment().options.maxSimRuns ?? 1000;

    constructor(private dataSource: DataSource) {}

    async get(): Promise<ProgressDTO> {
        const w = ACTIVITY_WINDOW_MINUTES;
        const q = (sql: string, params: any[] = []) => this.dataSource.query(sql, params);
        const [[activity], [hour], [inFlight], instances, nodes, simSets, processRows] = await Promise.all([
            q(
                `SELECT SUM(dispatchedAt > NOW() - INTERVAL ? MINUTE) AS dispatched,
                        SUM(completedAt > NOW() - INTERVAL ? MINUTE) AS results,
                        SUM(failedAt > NOW() - INTERVAL ? MINUTE) AS failed
                 FROM run WHERE dispatchedAt > NOW() - INTERVAL 1 DAY`,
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
            )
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
        const outlook = await this.outlook(averageRunMs, processes);
        const stepProgress = await this.stepProgress(simSets);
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
                averageRunMs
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
            outlook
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

    /** The known outstanding work and the fleet sizes that would finish it in the FINISH_TARGETS_MINUTES. */
    async outlook(averageRunMs: number | null, processes: ProgressProcessDTO[]): Promise<ProgressOutlookDTO> {
        const q = (sql: string, params: any[] = []) => this.dataSource.query(sql, params);
        // runs a converged simConfig needed, over the last day's convergence (falls back to minSimRuns)
        const [[typical], [due], [missing]] = await Promise.all([
            q(`SELECT AVG(runCount) AS n FROM sim_config WHERE converged = 1 AND end > NOW() - INTERVAL 1 DAY`),
            // unconverged simConfigs of steps still running: the runs they still need, at least one each
            q(
                `SELECT COUNT(*) AS configs, SUM(t.runCount) AS runs FROM (
                     SELECT DISTINCT sc.id, sc.runCount FROM sim_config sc
                     JOIN optimiser_state_convergence_tests_convergence_test l ON l.convergenceTestId = sc.convergenceTestId
                     JOIN optimiser_state o ON o.id = l.optimiserStateId JOIN sim_set s ON s.id = o.simSetId
                     WHERE sc.converged = 0 AND sc.state <> ? AND o.status NOT IN (?, ?) AND s.state NOT IN (?, ?)) t`,
                [States.FAILED, States.COMPLETED, States.FAILED, States.COMPLETED, States.FAILED]
            ),
            // org configs the unconverged convergence tests of running steps have still to create
            q(
                `SELECT SUM(GREATEST(0, GREATEST(?, COALESCE(t.requiredOrgConfigs, 0)) - t.orgConfigCount)) AS n FROM (
                     SELECT DISTINCT ct.id, ct.orgConfigCount, ct.requiredOrgConfigs FROM convergence_test ct
                     JOIN optimiser_state_convergence_tests_convergence_test l ON l.convergenceTestId = ct.id
                     JOIN optimiser_state o ON o.id = l.optimiserStateId JOIN sim_set s ON s.id = o.simSetId
                     WHERE ct.converged = 0 AND ct.state <> ? AND o.status NOT IN (?, ?) AND s.state NOT IN (?, ?)) t`,
                [this._minOrgConfigs, States.FAILED, States.COMPLETED, States.FAILED, States.COMPLETED, States.FAILED]
            )
        ]);
        const perConfig = Math.max(this._minSimRuns, Math.round(num(typical?.n)) || this._minSimRuns);
        const configs = num(due?.configs);
        // each unconverged simConfig: its typical total less the runs it has, at least one
        const runsDue = configs > 0 ? Math.max(configs, configs * perConfig - num(due?.runs)) : 0;
        const remainingRuns = Math.round(runsDue + num(missing?.n) * perConfig);
        // processes per fleet instance: the most heard from on one EC2 instance in the last hour
        const perInstance = new Map<string, number>();
        for (const p of processes) if (p.instance?.startsWith("i-") && !p.silent) perInstance.set(p.instance, (perInstance.get(p.instance) ?? 0) + 1);
        const processesPerInstance = Math.max(0, ...perInstance.values()) || 4;
        const workingProcesses = processes.filter((p) => !p.silent).length;
        const workMs = averageRunMs !== null ? remainingRuns * averageRunMs : null;
        return {
            remainingRuns,
            typicalRunsPerSimConfig: perConfig,
            processesPerInstance,
            averageRunMs,
            minutesAtCurrentRate: workMs !== null && workingProcesses > 0 ? Math.round(workMs / workingProcesses / 60000) : null,
            suggestions:
                workMs !== null && remainingRuns > 0
                    ? FINISH_TARGETS_MINUTES.map((finishMinutes) => ({
                          finishMinutes,
                          instances: Math.max(1, Math.ceil(workMs / (finishMinutes * 60000 * processesPerInstance)))
                      }))
                    : []
        };
    }
}
