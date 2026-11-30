import { Injectable, NotFoundException } from "@nestjs/common";
import { DataSource } from "typeorm";

/** What changes when a SimSet's data changes (steps, sim config states and run counts); "not modified" otherwise. */
export interface SimSetVersion {
    id: number;
    state: string;
    version: string;
}

/** Entries kept in the summary cache (most recently used first out last). */
export const SUMMARY_CACHE_SIZE = 16;

const json = (value: any): any => {
    if (typeof value !== "string") return value ?? null;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
};
const num = (value: any): number | null => (value === null || value === undefined ? null : Number(value));
const bool = (value: any): boolean => value === true || value === 1 || value === "1";
const iso = (value: any): string | null => (value ? new Date(value).toISOString() : null);

/**
 * A SimSet without the bulk: every step, design point (convergence test) and sim config, but org configs reduced to
 * their id, replicate and agent count (no agent tensors, which grow with the square of the agents). The same shape
 * as `GET /sim-set/:id`, so the analyst's views read either. Built with plain queries rather than the ORM's nested
 * relations, and cached by version: a completed SimSet is built once.
 */
@Injectable()
export class SimSetSummaryService {
    private _cache = new Map<number, { version: string; payload: any }>();
    private _hits = 0;
    private _builds = 0;

    constructor(private dataSource: DataSource) {}

    /** A version stamp that changes whenever the summary would: cheap enough to poll every minute. */
    async version(id: number): Promise<SimSetVersion> {
        const q = (sql: string, params: any[]) => this.dataSource.query(sql, params);
        const [simSet] = await q("SELECT id, state, currentOptimiserStateId FROM sim_set WHERE id = ?", [id]);
        if (!simSet) throw new NotFoundException(`SimSet ${id} not found`);
        const [[states], [configs]] = await Promise.all([
            q(
                "SELECT COUNT(*) AS n, COALESCE(SUM(status = 'completed'), 0) AS done, COALESCE(MAX(percentComplete), 0) AS pct FROM optimiser_state WHERE simSetId = ?",
                [id]
            ),
            q(
                `SELECT COUNT(*) AS n, COALESCE(SUM(sc.runCount), 0) AS runs, COALESCE(SUM(sc.state = 'completed'), 0) AS done,
                        COALESCE(SUM(sc.converged), 0) AS converged
                 FROM sim_config sc
                 WHERE sc.convergenceTestId IN (
                     SELECT l.convergenceTestId FROM optimiser_state_convergence_tests_convergence_test l
                     JOIN optimiser_state o ON o.id = l.optimiserStateId WHERE o.simSetId = ?)`,
                [id]
            )
        ]);
        const version = [
            simSet.state,
            simSet.currentOptimiserStateId ?? 0,
            num(states.n),
            num(states.done),
            num(states.pct),
            num(configs.n),
            num(configs.runs),
            num(configs.done),
            num(configs.converged)
        ].join("-");
        return { id, state: simSet.state, version };
    }

    /** The SimSet summary, from the cache when its version has not changed. */
    async summary(id: number): Promise<any> {
        const { version } = await this.version(id);
        const cached = this._cache.get(id);
        if (cached && cached.version === version) {
            this._hits++;
            // most recently used last
            this._cache.delete(id);
            this._cache.set(id, cached);
            return cached.payload;
        }
        const payload = await this._build(id, version);
        this._builds++;
        this._cache.delete(id);
        this._cache.set(id, { version, payload });
        while (this._cache.size > SUMMARY_CACHE_SIZE) this._cache.delete(this._cache.keys().next().value as number);
        return payload;
    }

    /** Cache counters (tests, diagnostics). */
    get stats(): { hits: number; builds: number; size: number } {
        return { hits: this._hits, builds: this._builds, size: this._cache.size };
    }

    private async _build(id: number, version: string): Promise<any> {
        const q = (sql: string, params: any[]) => this.dataSource.query(sql, params);
        const [simSet] = await q(
            `SELECT s.id, s.description, s.modelName, s.optimiserName, s.configuratorName, s.optimiserParams, s.state,
                    s.currentOptimiserStateId, p.id AS pId, p.days AS pDays, p.seed AS pSeed, p.randomStreamType AS pRandomStreamType
             FROM sim_set s LEFT JOIN sim_config_params p ON p.id = s.simConfigParamsId WHERE s.id = ?`,
            [id]
        );
        if (!simSet) throw new NotFoundException(`SimSet ${id} not found`);
        const states: any[] = await q(
            `SELECT id, stepCount, modelName, optimiserName, start, \`end\`, durationSec, percentComplete, status, optimiserData,
                    converged, performance
             FROM optimiser_state WHERE simSetId = ? ORDER BY stepCount, id`,
            [id]
        );
        const stateIds = states.map((s) => s.id);
        const links: any[] = stateIds.length
            ? await q(
                  "SELECT optimiserStateId, convergenceTestId FROM optimiser_state_convergence_tests_convergence_test WHERE optimiserStateId IN (?)",
                  [stateIds]
              )
            : [];
        const testIds = [...new Set(links.map((l) => l.convergenceTestId))];
        const [tests, configs]: [any[], any[]] = testIds.length
            ? await Promise.all([
                  q(
                      `SELECT ct.id, ct.orgConfigCount, ct.requiredOrgConfigs, ct.simConfigCount, ct.completedSimConfigCount, ct.resultCount,
                              ct.dispatchedRuns, ct.avgPerformance, ct.stdDevPerformance, ct.state, ct.converged,
                              cp.id AS cpId, cp.modelName AS cpModelName, cp.modelVersion AS cpModelVersion,
                              cp.configuratorName AS cpConfiguratorName, cp.data AS cpData, cp.hash AS cpHash,
                              cp.multipleOrgConfigs AS cpMultipleOrgConfigs
                       FROM convergence_test ct LEFT JOIN configurator_params cp ON cp.id = ct.configuratorParamsId
                       WHERE ct.id IN (?)`,
                      [testIds]
                  ),
                  q(
                      `SELECT sc.id, sc.orgConfigId, sc.convergenceTestId, sc.dispatchedRuns, sc.runCount, sc.start, sc.\`end\`, sc.durationSec,
                              sc.avgPerformance, sc.stdDevPerformance, sc.converged, sc.state, sc.days, sc.randomStreamType,
                              oc.replicate, oc.agentCount, oc.configuratorParamsId
                       FROM sim_config sc JOIN org_config oc ON oc.id = sc.orgConfigId
                       WHERE sc.convergenceTestId IN (?) ORDER BY sc.id`,
                      [testIds]
                  )
              ])
            : [[], []];

        const configsByTest = new Map<number, any[]>();
        for (const c of configs) {
            const list = configsByTest.get(c.convergenceTestId) ?? [];
            list.push({
                id: c.id,
                orgConfigId: c.orgConfigId,
                convergenceTestId: c.convergenceTestId,
                dispatchedRuns: num(c.dispatchedRuns),
                runCount: num(c.runCount),
                start: iso(c.start),
                end: iso(c.end),
                durationSec: num(c.durationSec),
                avgPerformance: num(c.avgPerformance),
                stdDevPerformance: num(c.stdDevPerformance),
                converged: bool(c.converged),
                state: c.state,
                days: num(c.days),
                randomStreamType: c.randomStreamType,
                orgConfig: { id: c.orgConfigId, replicate: num(c.replicate), agentCount: num(c.agentCount), configuratorParams: { id: c.configuratorParamsId } }
            });
            configsByTest.set(c.convergenceTestId, list);
        }
        const testById = new Map<number, any>();
        for (const t of tests) {
            testById.set(t.id, {
                id: t.id,
                orgConfigCount: num(t.orgConfigCount),
                requiredOrgConfigs: num(t.requiredOrgConfigs),
                simConfigCount: num(t.simConfigCount),
                completedSimConfigCount: num(t.completedSimConfigCount),
                resultCount: num(t.resultCount),
                dispatchedRuns: num(t.dispatchedRuns),
                avgPerformance: num(t.avgPerformance),
                stdDevPerformance: num(t.stdDevPerformance),
                state: t.state,
                converged: bool(t.converged),
                configuratorParams:
                    t.cpId === null || t.cpId === undefined
                        ? null
                        : {
                              id: t.cpId,
                              modelName: t.cpModelName,
                              modelVersion: t.cpModelVersion,
                              configuratorName: t.cpConfiguratorName,
                              data: json(t.cpData),
                              hash: t.cpHash,
                              multipleOrgConfigs: bool(t.cpMultipleOrgConfigs)
                          },
                simConfigs: configsByTest.get(t.id) ?? []
            });
        }
        const testsByState = new Map<number, any[]>();
        for (const l of links) {
            const test = testById.get(l.convergenceTestId);
            if (!test) continue;
            const list = testsByState.get(l.optimiserStateId) ?? [];
            list.push(test);
            testsByState.set(l.optimiserStateId, list);
        }
        return {
            id: simSet.id,
            description: simSet.description,
            modelName: simSet.modelName,
            optimiserName: simSet.optimiserName,
            configuratorName: simSet.configuratorName,
            optimiserParams: json(simSet.optimiserParams),
            state: simSet.state,
            currentOptimiserStateId: num(simSet.currentOptimiserStateId),
            simConfigParams:
                simSet.pId === null || simSet.pId === undefined
                    ? null
                    : { id: simSet.pId, days: num(simSet.pDays), seed: num(simSet.pSeed), randomStreamType: simSet.pRandomStreamType },
            version,
            optimiserStates: states.map((s) => ({
                id: s.id,
                stepCount: num(s.stepCount),
                modelName: s.modelName,
                optimiserName: s.optimiserName,
                start: iso(s.start),
                end: iso(s.end),
                durationSec: num(s.durationSec),
                percentComplete: num(s.percentComplete),
                status: s.status,
                optimiserData: json(s.optimiserData),
                converged: bool(s.converged),
                performance: num(s.performance),
                convergenceTests: (testsByState.get(s.id) ?? []).sort((a, b) => a.id - b.id)
            }))
        };
    }
}
