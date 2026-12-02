import { OrgConfig, SimConfig, SimConfigParams } from "aethon-arion-db";
import { newBaseSeed, orgConfigSeed } from "../../../../common/utils/convergence";
import { ConfiguratorParamData, ConfiguratorParamsDTO, OrgConfigDTO } from "aethon-arion-pipeline";
import { OrgConfigMatrixPinDTO, OrgConfigSummaryDTO } from "src/common/dto/org-config.dto";
import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { DataSource, EntityManager, In } from "typeorm";
import { ModelService } from "../../services/model/model.service";
import { ServerEnvironment } from "src/common/types/server.types";
import environment from "env/environment";

@Injectable()
export class OrgConfigService {
    private _dev: boolean = false;
    private _logger: Logger = new Logger(OrgConfigService.name);
    private _env: ServerEnvironment = environment();

    constructor(
        private dataSource: DataSource,
        private modelService: ModelService
    ) {
        this._dev = this._env.root.dev;
    }

    findOne(id: number): Promise<OrgConfigDTO> {
        return this.dataSource.getRepository(OrgConfig).findOneOrFail({
            where: { id: id },
            relations: { simConfigs: { simConfigParams: true }, configuratorParams: true }
        });
    }

    findAll(type?: string): Promise<OrgConfigDTO[]> {
        return this.dataSource
            .getRepository(OrgConfig)
            .find({ where: { configuratorParams: { modelName: type } }, relations: { configuratorParams: true } });
    }

    /**
     * Generates and stores an org config. With a replicate index, the configurator's random draws are seeded from
     * (base seed, replicate), so replicate k of every optimiser point shares its draws (common random numbers).
     */
    async create(
        configuratorParamsDTO: ConfiguratorParamsDTO<ConfiguratorParamData>,
        tEntityManager?: EntityManager,
        replicate?: number,
        baseSeed?: number
    ): Promise<OrgConfig> {
        if (!tEntityManager) tEntityManager = this.dataSource.createEntityManager();
        const model = this.modelService.getModel(configuratorParamsDTO.modelName);
        const configuratorName = configuratorParamsDTO.configuratorName || model.getDefaultConfigurator().name;
        const seed: number | undefined = replicate !== undefined ? orgConfigSeed(baseSeed, replicate) : undefined;
        return tEntityManager.getRepository(OrgConfig).save({
            ...model.getConfigurator(configuratorName).generate(configuratorParamsDTO, seed),
            replicate: replicate ?? null,
            simConfigs: [],
            configuratorParams: configuratorParamsDTO,
            type: model.name
        });
    }

    /**
     * The base seed of the simulation parameters, assigned on first use (0 for "static", a random draw for
     * "random"); a conditional update keeps concurrent first uses consistent.
     */
    async baseSeed(simConfigParamsId: number, tEntityManager?: EntityManager): Promise<number> {
        if (!tEntityManager) tEntityManager = this.dataSource.createEntityManager();
        const repository = tEntityManager.getRepository(SimConfigParams);
        const params: SimConfigParams = await repository.findOneByOrFail({ id: simConfigParamsId });
        if (params.seed !== null && params.seed !== undefined) return params.seed;
        await repository
            .createQueryBuilder()
            .update(SimConfigParams)
            .set({ seed: newBaseSeed(params.randomStreamType) })
            .where("id = :id", { id: simConfigParamsId })
            .andWhere("seed IS NULL")
            .execute();
        return (await repository.findOneByOrFail({ id: simConfigParamsId })).seed;
    }

    /**
     * Org configs for index tables, without the agent tensors (which grow with the square of the agents: 3,010 org
     * configs of 7 agents came to 18.6 MB): id, agent count, configurator params id and hash, and each sim config's
     * id, state, convergence, run count and average performance. One query, no ORM hydration.
     */
    async findLean(where: { agentCount?: number; running?: boolean }): Promise<any[]> {
        const conditions: string[] = [];
        const params: any[] = [];
        if (where.agentCount !== undefined) {
            conditions.push("oc.agentCount = ?");
            params.push(where.agentCount);
        }
        if (where.running) conditions.push("oc.id IN (SELECT orgConfigId FROM sim_config WHERE state = 'running')");
        const rows: any[] = await this.dataSource.query(
            `SELECT oc.id, oc.agentCount, oc.configuratorParamsId, cp.hash, cp.modelName,
                    sc.id AS scId, sc.state AS scState, sc.converged AS scConverged, sc.runCount AS scRunCount,
                    sc.avgPerformance AS scAvgPerformance, sc.stdDevPerformance AS scStdDevPerformance
             FROM org_config oc
             LEFT JOIN configurator_params cp ON cp.id = oc.configuratorParamsId
             LEFT JOIN sim_config sc ON sc.orgConfigId = oc.id
             ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""}
             ORDER BY oc.id, sc.id`,
            params
        );
        const byId = new Map<number, any>();
        const num = (v: any) => (v === null || v === undefined ? null : Number(v));
        for (const r of rows) {
            let org = byId.get(r.id);
            if (!org) {
                org = {
                    id: r.id,
                    agentCount: num(r.agentCount),
                    configuratorParams: { id: r.configuratorParamsId, hash: r.hash, modelName: r.modelName },
                    simConfigs: []
                };
                byId.set(r.id, org);
            }
            if (r.scId !== null && r.scId !== undefined)
                org.simConfigs.push({
                    id: r.scId,
                    orgConfigId: r.id,
                    state: r.scState,
                    converged: r.scConverged === 1 || r.scConverged === true || r.scConverged === "1",
                    runCount: num(r.scRunCount),
                    avgPerformance: num(r.scAvgPerformance),
                    stdDevPerformance: num(r.scStdDevPerformance)
                });
        }
        return [...byId.values()];
    }

    /**
     * The seed and settings to optimise the gains of one org config on its own matrices (see OrgConfigMatrixPinDTO).
     * The seed is the configurator parameters' matrixSeed when set, else the org config's replicate seed under its
     * simulation parameters' base seed. Pinnable only when regenerating the org config with that seed reproduces its
     * stored matrices exactly (it would not if the configurator's draws changed since it was made).
     */
    async matrixPin(id: number): Promise<OrgConfigMatrixPinDTO> {
        const q = (sql: string, params: any[]) => this.dataSource.query(sql, params);
        const [org] = await q(
            `SELECT oc.id, oc.agentCount, oc.replicate, oc.agentSet, cp.modelName, cp.configuratorName, cp.data
             FROM org_config oc JOIN configurator_params cp ON cp.id = oc.configuratorParamsId WHERE oc.id = ?`,
            [id]
        );
        if (!org) throw new NotFoundException(`OrgConfig ${id} not found`);
        const parse = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);
        const data: any = parse(org.data);
        const [sourceRow] = await q(
            `SELECT s.id AS simSetId, s.description, s.optimiserName, s.optimiserParams,
                    p.id AS paramsId, p.days, p.randomStreamType, p.seed
             FROM sim_config sc
             JOIN sim_config_params p ON p.id = sc.simConfigParamsId
             JOIN optimiser_state_convergence_tests_convergence_test l ON l.convergenceTestId = sc.convergenceTestId
             JOIN optimiser_state o ON o.id = l.optimiserStateId
             JOIN sim_set s ON s.id = o.simSetId
             WHERE sc.orgConfigId = ? ORDER BY s.id LIMIT 1`,
            [id]
        );
        const replicate: number | null = org.replicate === null || org.replicate === undefined ? null : Number(org.replicate);
        const pin: OrgConfigMatrixPinDTO = {
            orgConfigId: Number(org.id),
            pinnable: false,
            reason: null,
            agentCount: Number(org.agentCount),
            replicate,
            matrixSeed: null,
            modelName: org.modelName,
            configuratorName: org.configuratorName,
            configuratorParams: data,
            source: sourceRow
                ? {
                      simSetId: Number(sourceRow.simSetId),
                      description: sourceRow.description,
                      optimiserName: sourceRow.optimiserName,
                      optimiserParams: parse(sourceRow.optimiserParams),
                      simConfigParams: { id: Number(sourceRow.paramsId), days: Number(sourceRow.days), randomStreamType: sourceRow.randomStreamType }
                  }
                : null
        };
        const refuse = (reason: string) => ({ ...pin, reason });
        if (org.modelName !== "C1") return refuse(`Only C1 org configs can have their matrices fixed (this is ${org.modelName})`);
        if (!sourceRow) return refuse("The org config is not part of a SimSet");
        let seed: number | null = null;
        if (data?.matrixSeed !== undefined && data?.matrixSeed !== null) seed = Number(data.matrixSeed);
        else if (replicate !== null && sourceRow.seed !== null && sourceRow.seed !== undefined) seed = orgConfigSeed(Number(sourceRow.seed), replicate);
        if (seed === null) return refuse("The org config was created before per-replicate seeding: its random matrices cannot be regenerated");
        const configuratorParams = { ...data, matrixSeed: seed };
        let regenerated: any;
        try {
            const model = this.modelService.getModel(org.modelName);
            regenerated = model.getConfigurator(org.configuratorName).generate(
                { modelName: org.modelName, configuratorName: org.configuratorName, multipleOrgConfigs: false, data: configuratorParams } as any,
                seed
            ).agentSet;
        } catch (error) {
            return refuse(`The org config could not be regenerated: ${(error as Error)?.message ?? error}`);
        }
        if (!OrgConfigService.sameTensors(regenerated, parse(org.agentSet))) {
            return refuse("Regenerating the org config from its seed does not reproduce its matrices (the model's random draws have changed since it was made)");
        }
        return { ...pin, pinnable: true, matrixSeed: seed, configuratorParams };
    }

    /** True when two agent sets hold the same tensors (to 1e-12 relative). */
    static sameTensors(a: any, b: any): boolean {
        const keys = ["priorityTensor", "influenceTensor", "judgmentTensor", "incentiveTensor"];
        for (const key of keys) {
            const x: number[] = (a?.[key] ?? []).flat(Infinity);
            const y: number[] = (b?.[key] ?? []).flat(Infinity);
            if (x.length !== y.length) return false;
            for (let i = 0; i < x.length; i++) {
                if (Math.abs(x[i] - y[i]) > 1e-12 * Math.max(1, Math.abs(x[i]), Math.abs(y[i]))) return false;
            }
        }
        return true;
    }

    findRunning(): Promise<OrgConfigDTO[]> {
        return this.dataSource
            .getRepository(OrgConfig)
            .createQueryBuilder('orgConfig')
            .leftJoinAndSelect('orgConfig.simConfigs', 'simConfig')
            .leftJoinAndSelect('orgConfig.configuratorParams', 'configuratorParams')
            .where(qb => {
                const sub = qb.subQuery()
                    .select('sc.orgConfigId')
                    .from(SimConfig, 'sc')
                    .where('sc.state = :state')
                    .getQuery();
                return 'orgConfig.id IN ' + sub;
            })
            .setParameter('state', 'running')
            .getMany();
    }

    findByAgentCount(agentCount: number): Promise<OrgConfigDTO[]> {
        return this.dataSource.getRepository(OrgConfig).find({
            where: { agentCount },
            relations: { simConfigs: true, configuratorParams: true }
        });
    }

    getSummary(): Promise<OrgConfigSummaryDTO[]> {
        return this.dataSource.getRepository(OrgConfig)
            .createQueryBuilder('orgConfig')
            .select('orgConfig.agentCount', 'agentCount')
            .addSelect('COUNT(DISTINCT orgConfig.id)', 'orgConfigCount')
            .addSelect('AVG(simConfig.avgPerformance)', 'avgPerformance')
            .addSelect('MAX(simConfig.avgPerformance)', 'bestPerformance')
            .addSelect('STDDEV(simConfig.avgPerformance)', 'stdDevPerformance')
            .leftJoin('orgConfig.simConfigs', 'simConfig')
            .groupBy('orgConfig.agentCount')
            .orderBy('orgConfig.agentCount', 'ASC')
            .getRawMany()
            // the MySQL driver returns aggregates (COUNT, AVG of decimals) as strings; return numbers
            .then((rows: any[]) =>
                rows.map((row) => ({
                    agentCount: Number(row.agentCount),
                    orgConfigCount: Number(row.orgConfigCount),
                    avgPerformance: row.avgPerformance === null ? null : Number(row.avgPerformance),
                    bestPerformance: row.bestPerformance === null ? null : Number(row.bestPerformance),
                    stdDevPerformance: row.stdDevPerformance === null ? null : Number(row.stdDevPerformance)
                }))
            );
    }

    delete(id: number): Promise<number> {
        return this.modelService.deleteRecord(id, this._logger, this.dataSource.getRepository(OrgConfig));
    }
}
