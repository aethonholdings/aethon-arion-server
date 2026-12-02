import { Test } from "@nestjs/testing";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import * as bodyParser from "body-parser";
import request from "supertest";
import { DataSource } from "typeorm";
import { lastValueFrom } from "rxjs";
import { C1 } from "aethon-arion-c1";
import { DomainTypes, Logger, RandomStreamFactory } from "aethon-arion-pipeline";
import { RootModule } from "../src/modules/root/root.module";
import { SimSetService } from "../src/modules/core/endpoints/sim-set/sim-set.service";
import { SimConfigService } from "../src/modules/core/endpoints/sim-config/sim-config.service";
import { ResultService } from "../src/modules/core/endpoints/result/result.service";
import { FAILING_BELOW, outcomes, WORKING_ABOVE } from "../src/modules/core/endpoints/design-point/design-point.service";
import { DefaultExceptionFilter } from "../src/common/filters/default-exception/default-exception.filter";
import { APIRequestInterceptor } from "../src/common/interceptors/api-request/api-request.interceptor";

/** GET /design-point and /design-point/:id: design points with their outcomes as shares of the performance ceiling. */
describe("Design points (e2e)", () => {
    jest.setTimeout(300000);
    let app: INestApplication;
    let dataSource: DataSource;
    let simSetId: number;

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
        const simSet = await app.get(SimSetService).create({
            modelName: "C1",
            description: "design points e2e",
            optimiserParams: {
                init: {
                    type: "defined",
                    config: {
                        spans: 2,
                        layers: 2,
                        // gains of its own, so that its design points are not shared with other suites' SimSets
                        gains: { influence: 0.000011, judgment: 0.000031, incentive: 0.000011 },
                        graph: "top-down",
                        actionStateProbability: 0.85,
                        matrixInit: { influence: "purposeful", judgment: "random", incentive: "purposeful" },
                        board: { controlStep: false },
                        reporting: { unitPrice: 1, unitPayroll: 1 }
                    }
                },
                parameterSpace: [
                    { id: "gains.judgment", domain: { type: DomainTypes.CONTINUOUS, optimise: true, min: 0.000003, max: 0.0001, derivativeStepSize: 0.000003 } }
                ],
                iterations: { learningRate: 0.001, tolerance: 0.001, max: 10, maxStepFraction: 0.05 }
            }
        } as any);
        simSetId = simSet.id;
        // simulate runs until every sim config of the SimSet has a performance
        const simConfigs = app.get(SimConfigService);
        const results = app.get(ResultService);
        const logger = new Logger();
        for (let i = 0; i < 400; i++) {
            const [{ missing }] = await dataSource.query(
                `SELECT COUNT(*) AS missing FROM sim_config sc
                 JOIN optimiser_state_convergence_tests_convergence_test l ON l.convergenceTestId = sc.convergenceTestId
                 JOIN optimiser_state o ON o.id = l.optimiserStateId WHERE o.simSetId = ? AND sc.avgPerformance IS NULL`,
                [simSetId]
            );
            if (Number(missing) === 0) break;
            const job = await simConfigs.next("design-points");
            if (!job) break;
            await results.create(await lastValueFrom(C1.run$(job, RandomStreamFactory.seeded(...(job as any).seedKeys), logger, "design-points")));
        }
    });

    afterAll(async () => {
        await app.close();
    });

    it("summarises performances as shares of the ceiling", () => {
        expect(outcomes([10, 50, 90, 100], 100)).toEqual({
            meanPerformance: 62.5,
            sdPerformance: Math.sqrt(((10 - 62.5) ** 2 + (50 - 62.5) ** 2 + (90 - 62.5) ** 2 + (100 - 62.5) ** 2) / 3),
            meanShare: 0.625,
            sdShare: Math.sqrt(((10 - 62.5) ** 2 + (50 - 62.5) ** 2 + (90 - 62.5) ** 2 + (100 - 62.5) ** 2) / 3) / 100,
            failingShare: 0, // 10 is not below 10% of 100
            workingShare: 0.5
        });
        expect(outcomes([5, 95], 100)).toEqual(expect.objectContaining({ failingShare: 0.5, workingShare: 0.5 }));
        expect(outcomes([], 100)).toEqual({ meanPerformance: null, sdPerformance: null, meanShare: null, sdShare: null, failingShare: null, workingShare: null });
        expect(outcomes([1, 2], null).meanShare).toBeNull();
    });

    it("lists the SimSet's design points with their parameters, outcomes and the steps that used them", async () => {
        const response = await request(app.getHttpServer()).get("/arion/design-point").query({ model: "C1" });
        expect(response.status).toBe(200);
        const index = response.body.payload;
        expect(index.failingBelow).toBe(FAILING_BELOW);
        expect(index.workingAbove).toBe(WORKING_ABOVE);
        const ours = index.designPoints.filter((d: any) => d.simSets.some((s: any) => s.id === simSetId));
        expect(ours.length).toBeGreaterThan(1); // x and the judgment perturbations
        for (const d of ours) {
            const rows: any[] = await dataSource.query(
                `SELECT sc.avgPerformance, sc.runCount, oc.agentCount, oc.clockTickSeconds, p.days
                 FROM sim_config sc JOIN org_config oc ON oc.id = sc.orgConfigId JOIN convergence_test ct ON ct.id = sc.convergenceTestId
                 JOIN sim_config_params p ON p.id = ct.simConfigParamsId WHERE sc.convergenceTestId = ?`,
                [d.id]
            );
            const performances = rows.filter((r) => r.avgPerformance !== null).map((r) => Number(r.avgPerformance));
            const ceiling = 3 * 1 * ((Number(rows[0].days) * 8 * 3600) / Number(rows[0].clockTickSeconds)); // 3 agents, unit price 1
            expect(d.modelName).toBe("C1");
            expect(d.agentCount).toBe(3);
            expect(d.ceiling).toBeCloseTo(ceiling, 9);
            expect(d.orgConfigs).toBe(performances.length);
            expect(d.orgConfigs).toBeGreaterThan(0);
            expect(d.runs).toBe(rows.reduce((a, r) => a + Number(r.runCount), 0));
            const expected = outcomes(performances, ceiling);
            expect(d.meanShare).toBeCloseTo(expected.meanShare as number, 12);
            expect(d.failingShare).toBe(expected.failingShare);
            expect(d.workingShare).toBe(expected.workingShare);
            expect(d.configuratorParams.spans).toBe(2);
            expect(d.simSets.find((s: any) => s.id === simSetId).steps[0].stepCount).toBe(0);
        }
        // the model filter excludes other models
        const none = await request(app.getHttpServer()).get("/arion/design-point").query({ model: "NoSuchModel" });
        expect(none.body.payload.designPoints).toEqual([]);
    });

    it("returns one design point with its org configs, best first, and 404 for an unknown one", async () => {
        const index = (await request(app.getHttpServer()).get("/arion/design-point")).body.payload;
        const d = index.designPoints.find((x: any) => x.simSets.some((s: any) => s.id === simSetId) && x.orgConfigs > 1);
        const view = (await request(app.getHttpServer()).get(`/arion/design-point/${d.id}`)).body.payload;
        expect(view.id).toBe(d.id);
        expect(view.meanShare).toBeCloseTo(d.meanShare, 12);
        expect(view.orgConfigList.length).toBeGreaterThanOrEqual(d.orgConfigs);
        const performances = view.orgConfigList.map((o: any) => o.avgPerformance).filter((p: any) => p !== null);
        expect(performances).toEqual([...performances].sort((a: number, b: number) => b - a));
        for (const o of view.orgConfigList.filter((x: any) => x.avgPerformance !== null)) {
            expect(o.share).toBeCloseTo(o.avgPerformance / view.ceiling, 12);
            expect(o.replicate === null || Number.isInteger(o.replicate)).toBe(true); // null: made before per-replicate seeding
        }
        expect((await request(app.getHttpServer()).get("/arion/design-point/999999")).status).toBe(404);
    });
});
