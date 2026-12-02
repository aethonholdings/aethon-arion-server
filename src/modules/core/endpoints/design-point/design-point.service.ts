import { Injectable, NotFoundException } from "@nestjs/common";
import { DataSource } from "typeorm";
import { C1Presentation } from "aethon-arion-c1";
import { ModelPresentation } from "aethon-arion-pipeline";
import { DesignPointDTO, DesignPointIndexDTO, DesignPointOrgConfigDTO, DesignPointSimSetDTO, DesignPointViewDTO } from "./design-point.dto";

/** An org config below this share of its performance ceiling counts as failing. */
export const FAILING_BELOW = 0.1;
/** An org config above this share of its performance ceiling counts as working. */
export const WORKING_ABOVE = 0.8;

/** Model presentations by model name (performance ceilings). */
const PRESENTATIONS: { [model: string]: ModelPresentation } = { C1: C1Presentation };

const num = (v: any): number | null => (v === null || v === undefined ? null : Number(v));
const bool = (v: any): boolean => v === true || v === 1 || v === "1";
const parse = (v: any): any => (typeof v === "string" ? JSON.parse(v) : v);

/** Mean, sample standard deviation and the failing and working shares of performances against a ceiling. */
export function outcomes(performances: number[], ceiling: number | null) {
    const n = performances.length;
    const mean = n > 0 ? performances.reduce((a, b) => a + b, 0) / n : null;
    const sd = n > 1 && mean !== null ? Math.sqrt(performances.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : n === 1 ? 0 : null;
    const share = (v: number | null) => (v === null || !ceiling ? null : v / ceiling);
    return {
        meanPerformance: mean,
        sdPerformance: sd,
        meanShare: share(mean),
        sdShare: share(sd),
        failingShare: ceiling && n > 0 ? performances.filter((p) => p < FAILING_BELOW * ceiling).length / n : null,
        workingShare: ceiling && n > 0 ? performances.filter((p) => p > WORKING_ABOVE * ceiling).length / n : null
    };
}

/**
 * Design points (convergence tests): their parameters and their org configs' outcomes, as shares of the model's
 * performance ceiling, for the analyst's Design points pages and regression of outcomes on parameters.
 */
@Injectable()
export class DesignPointService {
    constructor(private dataSource: DataSource) {}

    async index(modelName?: string): Promise<DesignPointIndexDTO> {
        return { failingBelow: FAILING_BELOW, workingAbove: WORKING_ABOVE, designPoints: await this._designPoints(modelName) };
    }

    async view(id: number): Promise<DesignPointViewDTO> {
        const [point] = await this._designPoints(undefined, id);
        if (!point) throw new NotFoundException(`Design point ${id} not found`);
        const rows: any[] = await this.dataSource.query(
            `SELECT sc.id, sc.orgConfigId, oc.replicate, sc.runCount, sc.avgPerformance, sc.stdDevPerformance, sc.state, sc.converged
             FROM sim_config sc JOIN org_config oc ON oc.id = sc.orgConfigId WHERE sc.convergenceTestId = ?`,
            [id]
        );
        const orgConfigList: DesignPointOrgConfigDTO[] = rows
            .map((r) => ({
                orgConfigId: Number(r.orgConfigId),
                simConfigId: Number(r.id),
                replicate: num(r.replicate),
                runCount: Number(r.runCount ?? 0),
                avgPerformance: num(r.avgPerformance),
                stdDevPerformance: num(r.stdDevPerformance),
                share: r.avgPerformance === null || !point.ceiling ? null : Number(r.avgPerformance) / point.ceiling,
                state: r.state,
                converged: bool(r.converged)
            }))
            .sort((a, b) => (b.avgPerformance ?? -Infinity) - (a.avgPerformance ?? -Infinity) || a.orgConfigId - b.orgConfigId);
        return { ...point, failingBelow: FAILING_BELOW, workingAbove: WORKING_ABOVE, orgConfigList };
    }

    private async _designPoints(modelName?: string, id?: number): Promise<DesignPointDTO[]> {
        const q = (sql: string, params: any[]) => this.dataSource.query(sql, params);
        const where: string[] = [];
        const params: any[] = [];
        if (modelName) {
            where.push("cp.modelName = ?");
            params.push(modelName);
        }
        if (id !== undefined) {
            where.push("ct.id = ?");
            params.push(id);
        }
        const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
        const [tests, configs, links]: [any[], any[], any[]] = await Promise.all([
            q(
                `SELECT ct.id, ct.state, ct.converged, cp.modelName, cp.configuratorName, cp.hash, cp.data,
                        p.id AS paramsId, p.days, p.randomStreamType
                 FROM convergence_test ct
                 JOIN configurator_params cp ON cp.id = ct.configuratorParamsId
                 JOIN sim_config_params p ON p.id = ct.simConfigParamsId
                 ${filter} ORDER BY ct.id`,
                params
            ),
            q(
                `SELECT sc.convergenceTestId AS ct, sc.avgPerformance, sc.runCount, oc.agentCount, oc.clockTickSeconds
                 FROM sim_config sc JOIN org_config oc ON oc.id = sc.orgConfigId
                 JOIN convergence_test ct ON ct.id = sc.convergenceTestId
                 JOIN configurator_params cp ON cp.id = ct.configuratorParamsId ${filter}`,
                params
            ),
            q(
                `SELECT l.convergenceTestId AS ct, o.simSetId, o.stepCount, o.id AS optimiserStateId, s.description
                 FROM optimiser_state_convergence_tests_convergence_test l
                 JOIN optimiser_state o ON o.id = l.optimiserStateId
                 JOIN sim_set s ON s.id = o.simSetId
                 JOIN convergence_test ct ON ct.id = l.convergenceTestId
                 JOIN configurator_params cp ON cp.id = ct.configuratorParamsId ${filter}
                 ORDER BY o.simSetId, o.stepCount`,
                params
            )
        ]);
        const configsByTest = new Map<number, any[]>();
        for (const c of configs) configsByTest.set(Number(c.ct), [...(configsByTest.get(Number(c.ct)) ?? []), c]);
        const simSetsByTest = new Map<number, Map<number, DesignPointSimSetDTO>>();
        for (const l of links) {
            const byId = simSetsByTest.get(Number(l.ct)) ?? new Map<number, DesignPointSimSetDTO>();
            const simSet = byId.get(Number(l.simSetId)) ?? { id: Number(l.simSetId), description: l.description, steps: [] };
            simSet.steps.push({ stepCount: Number(l.stepCount), optimiserStateId: Number(l.optimiserStateId) });
            byId.set(simSet.id, simSet);
            simSetsByTest.set(Number(l.ct), byId);
        }
        return tests.map((t) => {
            const data = parse(t.data);
            const own = configsByTest.get(Number(t.id)) ?? [];
            const agentCount = own.length > 0 ? Number(own[0].agentCount) : 0;
            const clockTickSeconds = own.length > 0 ? Number(own[0].clockTickSeconds) : 0;
            const days = Number(t.days);
            const presentation = PRESENTATIONS[t.modelName];
            const ceiling = presentation?.performanceCeiling ? presentation.performanceCeiling({ data, agentCount, days, clockTickSeconds }) : null;
            const performances = own.filter((c) => c.avgPerformance !== null && c.avgPerformance !== undefined).map((c) => Number(c.avgPerformance));
            return {
                id: Number(t.id),
                state: t.state,
                converged: bool(t.converged),
                modelName: t.modelName,
                configuratorName: t.configuratorName,
                hash: t.hash,
                configuratorParams: data,
                simConfigParams: { id: Number(t.paramsId), days, randomStreamType: t.randomStreamType },
                agentCount,
                orgConfigs: performances.length,
                runs: own.reduce((sum, c) => sum + Number(c.runCount ?? 0), 0),
                ceiling,
                ...outcomes(performances, ceiling),
                simSets: [...(simSetsByTest.get(Number(t.id))?.values() ?? [])]
            };
        });
    }
}
