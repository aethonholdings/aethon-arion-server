import { Test } from "@nestjs/testing";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import * as bodyParser from "body-parser";
import request from "supertest";
import { DataSource } from "typeorm";
import { DomainTypes } from "aethon-arion-pipeline";
import { RootModule } from "../src/modules/root/root.module";
import { SimSetService } from "../src/modules/core/endpoints/sim-set/sim-set.service";
import { DefaultExceptionFilter } from "../src/common/filters/default-exception/default-exception.filter";
import { APIRequestInterceptor } from "../src/common/interceptors/api-request/api-request.interceptor";
import { orgConfigSeed } from "../src/common/utils/convergence";

/**
 * Optimising the gains of one org config on its own matrices: GET /org-config/:id/matrix-pin gives the seed that
 * regenerates the org config's random draws; a SimSet created with it (matrixSeed in its starting configuration,
 * only the gains optimised) gives every design point a single org config with those matrices, scaled by the gains.
 */
describe("Gains on one org config's matrices (e2e)", () => {
    jest.setTimeout(120000);
    let app: INestApplication;
    let dataSource: DataSource;
    let sourceSimSetId: number;

    const config = {
        spans: 2,
        layers: 2,
        gains: { influence: 0.00001, judgment: 0.00003, incentive: 0.00001 },
        graph: "top-down",
        actionStateProbability: 0.85,
        matrixInit: { influence: "purposeful", judgment: "random", incentive: "purposeful" },
        board: { controlStep: false },
        reporting: { unitPrice: 1, unitPayroll: 1 }
    };
    const gainSpace = [
        { id: "gains.influence", domain: { type: DomainTypes.CONTINUOUS, optimise: true, min: 0.000003, max: 0.0001, derivativeStepSize: 0.000003 } },
        { id: "gains.judgment", domain: { type: DomainTypes.CONTINUOUS, optimise: true, min: 0, max: 0.0001, derivativeStepSize: 0.000003 } },
        { id: "gains.incentive", domain: { type: DomainTypes.CONTINUOUS, optimise: true, min: 0.000001, max: 0.001, derivativeStepSize: 0.000001 } }
    ];
    const iterations = { learningRate: 0.001, tolerance: 0.001, max: 10, maxStepFraction: 0.05 };

    /** Org configs of a SimSet's design points: convergence test, judgment gain, replicate, agent set. */
    const orgConfigsOf = async (simSetId: number) =>
        (
            await dataSource.query(
                `SELECT DISTINCT oc.id, oc.replicate, oc.agentSet, sc.convergenceTestId AS ct, cp.data
                 FROM optimiser_state o
                 JOIN optimiser_state_convergence_tests_convergence_test l ON l.optimiserStateId = o.id
                 JOIN sim_config sc ON sc.convergenceTestId = l.convergenceTestId
                 JOIN org_config oc ON oc.id = sc.orgConfigId
                 JOIN configurator_params cp ON cp.id = oc.configuratorParamsId
                 WHERE o.simSetId = ? ORDER BY oc.id`,
                [simSetId]
            )
        ).map((r: any) => ({
            ...r,
            agentSet: typeof r.agentSet === "string" ? JSON.parse(r.agentSet) : r.agentSet,
            data: typeof r.data === "string" ? JSON.parse(r.data) : r.data
        }));
    const pinOf = async (id: number) => {
        const response = await request(app.getHttpServer()).get(`/arion/org-config/${id}/matrix-pin`);
        expect(response.status).toBe(200);
        return response.body.payload;
    };

    beforeAll(async () => {
        const moduleRef = await Test.createTestingModule({ imports: [RootModule] }).compile();
        app = moduleRef.createNestApplication({ bodyParser: false });
        app.setGlobalPrefix("arion");
        app.use(bodyParser.json({ limit: "50mb" }));
        app.useGlobalPipes(new ValidationPipe({ disableErrorMessages: false }));
        app.useGlobalFilters(new DefaultExceptionFilter());
        app.useGlobalInterceptors(new APIRequestInterceptor());
        await app.init();
        dataSource = app.get(DataSource);
        // a SimSet whose random judgment gives every replicate its own matrices
        const source = await app.get(SimSetService).create({
            modelName: "C1",
            description: "matrix pin source",
            optimiserParams: { init: { type: "defined", config }, parameterSpace: gainSpace, iterations }
        } as any);
        sourceSimSetId = source.id;
    });

    afterAll(async () => {
        await app.close();
    });

    it("gives the seed of a replicate's draws, its settings with the seed, and its SimSet", async () => {
        const orgs = await orgConfigsOf(sourceSimSetId);
        const org = orgs.find((o: any) => o.replicate === 2 && o.data.gains.judgment === config.gains.judgment && o.data.gains.influence === config.gains.influence && o.data.gains.incentive === config.gains.incentive);
        expect(org).toBeDefined();
        const [params] = await dataSource.query(
            `SELECT p.id, p.seed FROM sim_set s JOIN sim_config_params p ON p.id = s.simConfigParamsId WHERE s.id = ?`,
            [sourceSimSetId]
        );
        const pin = await pinOf(org.id);
        expect(pin.pinnable).toBe(true);
        expect(pin.reason).toBeNull();
        expect(pin.replicate).toBe(2);
        expect(pin.matrixSeed).toBe(orgConfigSeed(Number(params.seed), 2));
        expect(pin.configuratorParams).toEqual({ ...org.data, matrixSeed: pin.matrixSeed });
        expect(pin.source.simSetId).toBe(sourceSimSetId);
        expect(pin.source.simConfigParams.id).toBe(Number(params.id));
        expect(pin.source.optimiserParams.parameterSpace.map((p: any) => p.id)).toEqual(gainSpace.map((p) => p.id));
    });

    it("creates a SimSet whose design points each have one org config with the pinned matrices, scaled by the gains", async () => {
        const orgs = await orgConfigsOf(sourceSimSetId);
        const source = orgs.find((o: any) => o.replicate === 2 && o.data.gains.judgment === config.gains.judgment && o.data.gains.influence === config.gains.influence && o.data.gains.incentive === config.gains.incentive);
        const pin = await pinOf(source.id);
        const pinned = await app.get(SimSetService).create({
            modelName: "C1",
            description: "Gains · org config " + source.id,
            simConfigParams: pin.source.simConfigParams,
            optimiserParams: { init: { type: "defined", config: pin.configuratorParams }, parameterSpace: gainSpace, iterations }
        } as any);
        const pinnedOrgs = await orgConfigsOf(pinned.id);
        const byTest = new Map<number, any[]>();
        for (const o of pinnedOrgs) byTest.set(o.ct, [...(byTest.get(o.ct) ?? []), o]);
        expect(byTest.size).toBeGreaterThan(1); // x and the gain perturbations
        for (const list of byTest.values()) expect(list.length).toBe(1); // one org config per design point
        const flat = (o: any, key: string): number[] => o.agentSet[key].flat(Infinity);
        for (const o of pinnedOrgs) {
            expect(o.data.matrixSeed).toBe(pin.matrixSeed);
            // every matrix is the source's, times the ratio of the gains
            for (const [key, gain] of [["judgmentTensor", "judgment"], ["influenceTensor", "influence"], ["incentiveTensor", "incentive"]]) {
                const k = o.data.gains[gain] / source.data.gains[gain];
                const a = flat(source, key);
                const b = flat(o, key);
                expect(b.length).toBe(a.length);
                b.forEach((v, i) => expect(v).toBeCloseTo(k * a[i], 15));
            }
        }
        // the x design point reproduces the source org config exactly
        const x = pinnedOrgs.find((o: any) => o.data.gains.judgment === source.data.gains.judgment && o.data.gains.influence === source.data.gains.influence && o.data.gains.incentive === source.data.gains.incentive);
        expect(x.agentSet).toEqual(source.agentSet);
        // a pinned org config can itself be pinned, to the same seed
        expect((await pinOf(x.id)).matrixSeed).toBe(pin.matrixSeed);
    });

    it("refuses to fix matrices it cannot regenerate, and SimSets that would change more than the gains", async () => {
        const orgs = await orgConfigsOf(sourceSimSetId);
        const [a, b] = orgs.filter((o: any) => o.data.matrixSeed === undefined);
        // stored matrices that the seed does not reproduce
        const tampered = JSON.parse(JSON.stringify(a.agentSet));
        tampered.judgmentTensor[0][0][0][0] = tampered.judgmentTensor[0][0][0][0] + 1;
        await dataSource.query("UPDATE org_config SET agentSet = ? WHERE id = ?", [JSON.stringify(tampered), a.id]);
        const changed = await pinOf(a.id);
        expect(changed.pinnable).toBe(false);
        expect(changed.matrixSeed).toBeNull();
        expect(changed.reason).toMatch(/does not reproduce/);
        // an org config from before per-replicate seeding
        await dataSource.query("UPDATE org_config SET replicate = NULL WHERE id = ?", [b.id]);
        expect((await pinOf(b.id)).reason).toMatch(/before per-replicate seeding/);
        expect((await request(app.getHttpServer()).get("/arion/org-config/999999/matrix-pin")).status).toBe(404);
        // only the gains may be optimised on fixed matrices
        const pin = await pinOf(orgs.find((o: any) => o.id !== a.id && o.id !== b.id && o.data.matrixSeed === undefined).id);
        await expect(
            app.get(SimSetService).create({
                modelName: "C1",
                description: "pinned with layers",
                optimiserParams: {
                    init: { type: "defined", config: pin.configuratorParams },
                    parameterSpace: [...gainSpace, { id: "layers", domain: { type: DomainTypes.DISCRETE, optimise: true, min: 1, max: 3, derivativeStepSize: 1 } }],
                    iterations
                }
            } as any)
        ).rejects.toThrow(/only the gains can be optimised/);
    });
});
