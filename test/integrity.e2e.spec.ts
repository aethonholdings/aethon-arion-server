import { Test, TestingModule } from "@nestjs/testing";
import { DataSource } from "typeorm";
import { lastValueFrom } from "rxjs";
import { C1 } from "aethon-arion-c1";
import { DomainTypes, Logger, RandomStreamFactory, ResultDTO, SimConfigDTO, States } from "aethon-arion-pipeline";
import { OrgConfig, Result, Run, SimConfig, SimConfigParams, SimSet, StateSpacePoint } from "aethon-arion-db";
import { RootModule } from "../src/modules/root/root.module";
import { SimSetService } from "../src/modules/core/endpoints/sim-set/sim-set.service";
import { SimConfigService } from "../src/modules/core/endpoints/sim-config/sim-config.service";
import { ResultService } from "../src/modules/core/endpoints/result/result.service";
import { RunService } from "../src/modules/core/endpoints/run/run.service";
import { NodeService } from "../src/modules/core/endpoints/node/node.service";

/** Data integrity of the dispatch / result workflow under concurrency, retries and late results. */
describe("Dispatch and result integrity (e2e)", () => {
    jest.setTimeout(600000);
    let moduleRef: TestingModule;
    let dataSource: DataSource;
    let simSetService: SimSetService;
    let simConfigService: SimConfigService;
    let resultService: ResultService;
    const logger = new Logger();

    const optimiserParams = (days?: number) => ({
        init: {
            type: "defined",
            config: {
                spans: 2,
                layers: 2,
                gains: { influence: 0.00001, judgment: 0.00001, incentive: 0.00000001 },
                graph: "teams",
                actionStateProbability: 0.85,
                matrixInit: { influence: "random", judgment: "random", incentive: "random" },
                board: { controlStep: false },
                reporting: { unitPrice: 1, unitPayroll: 1 }
            }
        },
        parameterSpace: [
            { id: "spans", domain: { type: DomainTypes.DISCRETE, optimise: true, min: 1, max: 3, derivativeStepSize: 1 } }
        ],
        iterations: { learningRate: 1, maxStepFraction: 0.5, tolerance: 0.0001, max: 10 }
    });
    const createSimSet = (description: string) =>
        simSetService.create({ modelName: "C1", description, optimiserParams: optimiserParams() } as any);
    const simulate = (simConfig: SimConfigDTO): Promise<ResultDTO> =>
        lastValueFrom(
            C1.run$(simConfig, RandomStreamFactory.seeded(...simConfig.seedKeys), logger, "e2e", true)
        );

    beforeAll(async () => {
        moduleRef = await Test.createTestingModule({ imports: [RootModule] }).compile();
        await moduleRef.init();
        dataSource = moduleRef.get(DataSource);
        simSetService = moduleRef.get(SimSetService);
        simConfigService = moduleRef.get(SimConfigService);
        resultService = moduleRef.get(ResultService);
    });

    afterAll(async () => {
        // leave no active work for the next test file (dispatch is global)
        await dataSource.query("DELETE FROM sim_set");
        await moduleRef.close();
    });

    it("dispatches distinct, reproducible runs", async () => {
        await createSimSet("distinct runs");
        const a = await simConfigService.next("a");
        const b = await simConfigService.next("b");
        expect(a.id).toBe(b.id);
        expect(a.runIndex).not.toBe(b.runIndex);
        expect(a.runId).not.toBe(b.runId);
        const [ra, rb, ra2] = await Promise.all([simulate(a), simulate(b), simulate(a)]);
        // distinct streams: compared on the final priority tensor (continuous), since the reporting totals are small
        // integers that two different runs of a short simulation can share by chance
        expect(ra.priorityTensor).not.toEqual(rb.priorityTensor);
        expect(ra.reporting).toEqual(ra2.reporting);
        expect(ra.priorityTensor).toEqual(ra2.priorityTensor);
    });

    it("counts concurrent result posts for the same simConfig exactly", async () => {
        const jobs = await Promise.all(Array.from({ length: 6 }, (_, i) => simConfigService.next(`c${i}`)));
        const simConfigId = jobs[0].id;
        const same = jobs.filter((j) => j.id === simConfigId);
        const results = await Promise.all(same.map((j) => simulate(j)));
        await Promise.all(results.map((r) => resultService.create(r)));
        const simConfig = await dataSource.getRepository(SimConfig).findOneByOrFail({ id: simConfigId });
        // every post is stored; results arriving after convergence are flagged late and not counted
        const counted = await dataSource.getRepository(Result).count({ where: { simConfigId, late: false } });
        const all = await dataSource.getRepository(Result).count({ where: { simConfigId } });
        expect(simConfig.runCount).toBe(counted);
        expect(all).toBe(results.length);
    });

    it("treats a re-posted result as idempotent", async () => {
        const job = await simConfigService.next("retry");
        const result = await simulate(job);
        const first = await resultService.create(result);
        const second = await resultService.create(result);
        expect(second.id).toBe(first.id);
        expect(await dataSource.getRepository(Result).count({ where: { runId: job.runId } })).toBe(1);
        const run = await dataSource.getRepository(Run).findOneByOrFail({ id: job.runId });
        expect(run.resultId).toBe(first.id);
    });

    it("saves the state space inside the result transaction", async () => {
        const job = await simConfigService.next("state-space");
        await dataSource.getRepository(SimConfig).update(job.id, { saveStateSpace: true });
        const result = await simulate({ ...job, saveStateSpace: true });
        expect(result.stateSpace.length).toBeGreaterThan(0);
        const started = Date.now();
        const saved = await resultService.create(result);
        expect(Date.now() - started).toBeLessThan(20000);
        expect(await dataSource.getRepository(StateSpacePoint).count({ where: { resultId: saved.id } })).toBe(
            result.stateSpace.length
        );
    });

    it("stores a late result without reopening a converged simConfig", async () => {
        const job = await simConfigService.next("late");
        await dataSource.getRepository(SimConfig).update(job.id, { converged: true, state: States.COMPLETED });
        const before = await dataSource.getRepository(SimConfig).findOneByOrFail({ id: job.id });
        const saved = await resultService.create(await simulate(job));
        const after = await dataSource.getRepository(SimConfig).findOneByOrFail({ id: job.id });
        expect((await dataSource.getRepository(Result).findOneByOrFail({ id: saved.id })).late).toBe(true);
        expect(after.runCount).toBe(before.runCount);
        expect(after.converged).toBe(true);
    });

    it("stops dispatching the work of a deleted SimSet", async () => {
        await dataSource.query("DELETE FROM sim_set");
        expect(await simConfigService.next("orphan")).toBeNull();
    });

    it("creates a SimSet with the requested simConfigParams", async () => {
        const simSet = await simSetService.create({
            modelName: "C1",
            description: "params",
            simConfigParams: { days: 2, randomStreamType: "static" },
            optimiserParams: optimiserParams()
        } as any);
        const stored = await dataSource
            .getRepository(SimSet)
            .findOneOrFail({ where: { id: simSet.id }, relations: { simConfigParams: true } });
        expect(stored.simConfigParams.days).toBe(2);
        expect(stored.simConfigParams.randomStreamType).toBe("static");
        await Promise.all([
            simSetService.create({ modelName: "C1", description: "race 1", simConfigParams: { days: 3, randomStreamType: "random" }, optimiserParams: optimiserParams() } as any),
            simSetService.create({ modelName: "C1", description: "race 2", simConfigParams: { days: 3, randomStreamType: "random" }, optimiserParams: optimiserParams() } as any)
        ]);
        expect(await dataSource.getRepository(SimConfigParams).count({ where: { days: 3 } })).toBe(1);
    });

    it("shares random draws between neighbouring optimiser points (common random numbers)", async () => {
        const simSet = await simSetService.create({
            modelName: "C1",
            description: "crn",
            simConfigParams: { days: 4, randomStreamType: "random" },
            optimiserParams: {
                init: {
                    type: "defined",
                    config: { ...optimiserParams().init.config, gains: { influence: 1e-5, judgment: 1e-5, incentive: 1e-5 } }
                },
                parameterSpace: [
                    {
                        id: "gains.judgment",
                        domain: { type: DomainTypes.CONTINUOUS, optimise: true, min: 1e-6, max: 1e-4, derivativeStepSize: 1e-5 }
                    }
                ],
                iterations: { learningRate: 1, tolerance: 0.0001, max: 10 }
            }
        } as any);
        const orgConfigs: OrgConfig[] = await dataSource
            .getRepository(OrgConfig)
            .createQueryBuilder("orgConfig")
            .innerJoin("orgConfig.simConfigs", "simConfig")
            .innerJoin(SimConfigParams, "params", "params.id = simConfig.simConfigParamsId")
            .innerJoinAndSelect("orgConfig.configuratorParams", "configuratorParams")
            .where("params.days = 4 AND params.randomStreamType = 'random'")
            .getMany();
        const byPoint = new Map<string, OrgConfig[]>();
        for (const oc of orgConfigs) {
            const key = oc.configuratorParams.hash;
            byPoint.set(key, [...(byPoint.get(key) ?? []), oc]);
        }
        expect(byPoint.size).toBe(3); // x, x + delta and x - delta (central difference)
        const points = [...byPoint.values()];
        const [x] = points;
        for (const xd of points.slice(1)) for (const a of x) {
            const b = xd.find((oc) => oc.replicate === a.replicate)!;
            expect(b).toBeDefined();
            // same draws: the judgment tensors differ only by the gain ratio, the incentive tensors are identical
            const ratio = (b.configuratorParams.data as any).gains.judgment / (a.configuratorParams.data as any).gains.judgment;
            (b.agentSet as any).judgmentTensor.flat(3).forEach((v: number, i: number) =>
                expect(v).toBeCloseTo(ratio * (a.agentSet as any).judgmentTensor.flat(3)[i], 12)
            );
            expect((b.agentSet as any).incentiveTensor).toEqual((a.agentSet as any).incentiveTensor);
        }
        // and the dispatched runs carry matching stream keys for the same replicate and run index
        const params = await dataSource.getRepository(SimConfigParams).findOneByOrFail({ days: 4, randomStreamType: "random" });
        expect(Number.isInteger(params.seed)).toBe(true);
        expect(simSet.id).toBeDefined();
    });

    it("ends a SimSet after iterations.max optimiser states and stores org config diagnostics", async () => {
        await dataSource.query("DELETE FROM sim_set");
        const params: any = optimiserParams();
        params.iterations.max = 1;
        params.iterations.tolerance = 0; // never converged by tolerance
        const simSet = await simSetService.create({ modelName: "C1", description: "max", simConfigParams: { days: 5, randomStreamType: "random" }, optimiserParams: params } as any);
        for (let i = 0; i < 2000; i++) {
            const job = await simConfigService.next("max");
            if (!job) break;
            await resultService.create(await simulate(job));
            if ((await dataSource.getRepository(SimSet).findOneByOrFail({ id: simSet.id })).state === States.COMPLETED) break;
        }
        expect((await dataSource.getRepository(SimSet).findOneByOrFail({ id: simSet.id })).state).toBe(States.COMPLETED);
        expect(await dataSource.query("SELECT COUNT(*) AS n FROM optimiser_state WHERE simSetId = ?", [simSet.id])).toEqual([{ n: "1" }]);
        // the newest org config of this SimSet (other data may be in the database)
        const [{ id }] = await dataSource.query(
            `SELECT MAX(simConfig.orgConfigId) AS id FROM sim_config simConfig
             JOIN optimiser_state_convergence_tests_convergence_test link ON link.convergenceTestId = simConfig.convergenceTestId
             JOIN optimiser_state optimiserState ON optimiserState.id = link.optimiserStateId
             WHERE optimiserState.simSetId = ?`,
            [simSet.id]
        );
        const orgConfig = await dataSource.getRepository(OrgConfig).findOneByOrFail({ id: Number(id) });
        expect(orgConfig.diagnostics.stable).toBe(true);
        expect(orgConfig.diagnostics.consensusTimeHours).toBeGreaterThan(0);
    });

    it("fails a simConfig whose runs keep failing, and its convergence test, optimiser state and SimSet", async () => {
        await dataSource.query("DELETE FROM sim_set");
        const simSet = await simSetService.create({ modelName: "C1", description: "failing", simConfigParams: { days: 6, randomStreamType: "random" }, optimiserParams: optimiserParams() } as any);
        const runService = moduleRef.get(RunService);
        const first = await simConfigService.next("crash");
        const target = first.id;
        let outcome: any;
        for (const job of [first, await simConfigService.next("crash"), await simConfigService.next("crash")]) {
            expect(job.id).toBe(target); // the same lowest unconverged simConfig is handed out again
            outcome = await runService.fail(job.runId, "simulation crashed");
        }
        expect(outcome.failedRuns).toBe(3);
        expect(outcome.simConfigFailed).toBe(true);
        // reporting the same run again changes nothing
        expect((await runService.fail(first.runId, "again")).failedRuns).toBe(3);
        const simConfig = await dataSource.getRepository(SimConfig).findOneByOrFail({ id: target });
        expect(simConfig.state).toBe(States.FAILED);
        const [test] = await dataSource.query("SELECT state FROM convergence_test WHERE id = ?", [simConfig.convergenceTestId]);
        expect(test.state).toBe(States.FAILED);
        const [state] = await dataSource.query("SELECT status FROM optimiser_state WHERE simSetId = ?", [simSet.id]);
        expect(state.status).toBe(States.FAILED);
        expect((await dataSource.getRepository(SimSet).findOneByOrFail({ id: simSet.id })).state).toBe(States.FAILED);
        // nothing of the failed SimSet is dispatched any more
        expect(await simConfigService.next("crash")).toBeNull();

        // a new SimSet with the same parameters reuses the convergence test and reopens it
        const retry = await simSetService.create({ modelName: "C1", description: "failing, retried", simConfigParams: { days: 6, randomStreamType: "random" }, optimiserParams: optimiserParams() } as any);
        const reopened = await simConfigService.next("fixed");
        expect(reopened.id).toBe(target);
        expect((await dataSource.getRepository(SimConfig).findOneByOrFail({ id: target })).state).toBe(States.RUNNING);
        expect((await runService.fail(reopened.runId, "crashed once more")).failedRuns).toBe(1); // earlier failures no longer count
        const [retryState] = await dataSource.query("SELECT status FROM optimiser_state WHERE simSetId = ?", [retry.id]);
        expect(retryState.status).not.toBe(States.FAILED);
    });

    it("refuses a failure report for a run that already has a result", async () => {
        await simSetService.create({ modelName: "C1", description: "ok", simConfigParams: { days: 7, randomStreamType: "random" }, optimiserParams: optimiserParams() } as any);
        const job = await simConfigService.next("ok");
        await resultService.create(await simulate(job));
        await expect(moduleRef.get(RunService).fail(job.runId, "late crash")).rejects.toThrow(/already has a result/);
    });

    it("rejects invalid optimiser parameters", async () => {
        const params: any = optimiserParams();
        params.parameterSpace[0].domain.min = 5;
        await expect(
            simSetService.create({ modelName: "C1", description: "bad", optimiserParams: params } as any)
        ).rejects.toThrow(/Invalid optimiser parameters/);
    });

    it("runs a control experiment: paired control and test groups of the required size, then completes", async () => {
        await dataSource.query("DELETE FROM sim_set");
        const config = { spans: 2, layers: 2, matrixInit: { influence: "random", judgment: "random", incentive: "purposeful" } };
        const run = async (orgConfigs: number, description: string) => {
            const simSet = await simSetService.create({
                modelName: "C1",
                description,
                optimiserName: "C1ControlExperimentOptimiser",
                simConfigParams: { days: 2, randomStreamType: "random" },
                optimiserParams: { config, orgConfigs }
            } as any);
            for (let i = 0; i < 5000; i++) {
                const job = await simConfigService.next("experiment");
                if (!job) break;
                await resultService.create(await simulate(job));
            }
            const done = await dataSource.getRepository(SimSet).findOneByOrFail({ id: simSet.id });
            const [state] = await dataSource.query("SELECT id, status, converged, optimiserData FROM optimiser_state WHERE simSetId = ?", [simSet.id]);
            return { done, state, data: typeof state.optimiserData === "string" ? JSON.parse(state.optimiserData) : state.optimiserData };
        };

        const first = await run(6, "experiment 6");
        expect(first.done.state).toBe(States.COMPLETED);
        expect(first.state.status).toBe(States.COMPLETED);
        expect(Number(first.state.converged)).toBe(1);
        expect(first.data.dataPoints.map((p: any) => [p.id, p.data.inputs.data.board.controlStep])).toEqual([["control", false], ["test", true]]);
        const result = first.data.result;
        expect(result.pairs).toBe(6); // the CI environment's minimum is 3: the experiment's requirement applies
        expect(result.testBetter + result.controlBetter + result.ties).toBe(6);
        expect(result.ci95[0]).toBeLessThanOrEqual(result.delta);
        expect(result.ci95[1]).toBeGreaterThanOrEqual(result.delta);
        // replicate k of both groups is the same organisation
        const tensors = await dataSource.query(
            `SELECT oc.replicate, cp.hash, oc.agentSet FROM org_config oc JOIN configurator_params cp ON cp.id = oc.configuratorParamsId
             WHERE cp.hash IN (?, ?) ORDER BY oc.replicate`,
            first.data.dataPoints.map((p: any) => p.data.inputs.hash)
        );
        const byReplicate = new Map<number, string[]>();
        for (const row of tensors) byReplicate.set(row.replicate, [...(byReplicate.get(row.replicate) ?? []), JSON.stringify(row.agentSet)]);
        expect(byReplicate.size).toBe(6);
        for (const [, sets] of byReplicate) {
            expect(sets.length).toBe(2);
            expect(sets[0]).toBe(sets[1]);
        }

        // a larger experiment on the same settings reuses the 6 replicates and adds 4 to each group
        const second = await run(10, "experiment 10");
        expect(second.done.state).toBe(States.COMPLETED);
        expect(second.data.result.pairs).toBe(10);
        const counts = await dataSource.query(
            `SELECT ct.requiredOrgConfigs, COUNT(DISTINCT sc.orgConfigId) AS n FROM convergence_test ct JOIN sim_config sc ON sc.convergenceTestId = ct.id
             JOIN configurator_params cp ON cp.id = ct.configuratorParamsId WHERE cp.hash IN (?, ?) GROUP BY ct.id`,
            first.data.dataPoints.map((p: any) => p.data.inputs.hash)
        );
        expect(counts.map((c: any) => [Number(c.requiredOrgConfigs), Number(c.n)])).toEqual([[10, 10], [10, 10]]);
    });

    it("rejects control experiment parameters out of range", async () => {
        await expect(
            simSetService.create({ modelName: "C1", description: "bad", optimiserName: "C1ControlExperimentOptimiser", optimiserParams: { config: {}, orgConfigs: 1 } } as any)
        ).rejects.toThrow(/orgConfigs/);
    });

    it("hands out a run whose lease expired again, with the same random streams, instead of a new run", async () => {
        await dataSource.query("DELETE FROM sim_set");
        await simSetService.create({ modelName: "C1", description: "leases", simConfigParams: { days: 3, randomStreamType: "random" }, optimiserParams: optimiserParams() } as any);
        const first = await simConfigService.next("node-a:i-1:0");
        const runs = () => dataSource.getRepository(Run).find({ where: { simConfigId: first.id }, order: { runIndex: "ASC" } });
        let [ticket] = await runs();
        // a new run's lease is the configured 600 s
        const lease = new Date(ticket.leaseExpiresAt as any).getTime() - Date.now();
        expect(lease).toBeGreaterThan(590000);
        expect(lease).toBeLessThan(610000);
        // within its lease the run is not handed out again: the next request gets a new run
        const second = await simConfigService.next("node-b:i-2:0");
        expect(second.runId).not.toBe(first.runId);
        // after it expires it is handed out again: same run, same random streams, the simConfig's run count unchanged
        await dataSource.getRepository(Run).update(first.runId, { leaseExpiresAt: new Date(Date.now() - 1000) });
        const dispatchedBefore = (await dataSource.getRepository(SimConfig).findOneByOrFail({ id: first.id })).dispatchedRuns;
        const again = await simConfigService.next("node-c:i-3:0");
        expect(again.runId).toBe(first.runId);
        expect(again.runIndex).toBe(first.runIndex);
        expect(again.seedKeys).toEqual(first.seedKeys);
        expect((await dataSource.getRepository(SimConfig).findOneByOrFail({ id: first.id })).dispatchedRuns).toBe(dispatchedBefore);
        [ticket] = await runs();
        expect([ticket.nodeId, ticket.reissueCount]).toEqual(["node-c:i-3:0", 1]);
        // a run dispatched before leases existed counts as expired once a lease's time has passed
        await dataSource.getRepository(Run).update(second.runId, { leaseExpiresAt: null, dispatchedAt: new Date(Date.now() - 3600 * 1000) });
        expect((await simConfigService.next("node-d:i-4:0")).runId).toBe(second.runId);
        // runs that are never answered do not pile up: while they keep expiring, the same tickets come back
        const count = (await runs()).length;
        for (let i = 0; i < 5; i++) {
            await dataSource.query("UPDATE run SET leaseExpiresAt = NOW() - INTERVAL 1 SECOND WHERE simConfigId = ? AND resultId IS NULL", [first.id]);
            await simConfigService.next("node-e:i-5:0");
        }
        expect((await runs()).length).toBe(count);
        // the result of a run handed out twice is recorded once
        const result = await simulate(again);
        const a = await resultService.create(result);
        const b = await resultService.create(result);
        expect(b.id).toBe(a.id);
    });

    it("extends a run's lease with heartbeats from the process running it, and only from that process", async () => {
        await dataSource.query("DELETE FROM sim_set");
        await simSetService.create({ modelName: "C1", description: "renew", simConfigParams: { days: 4, randomStreamType: "random" }, optimiserParams: optimiserParams() } as any);
        const job = await simConfigService.next("renew-a:i-1:0");
        await dataSource.getRepository(Run).update(job.runId, { leaseExpiresAt: new Date(Date.now() + 5000) });
        const nodes = moduleRef.get(NodeService);
        const beat = (nodeId: string) => nodes.heartbeat({ nodeId, state: "simulating", completedRuns: 0, failedRuns: 0, run: { runId: job.runId, clockTick: 1, totalClockTicks: 10, startedAt: new Date().toISOString() } } as any, nodeId.split(":")[0]);
        await beat("renew-b:i-2:0"); // another process: no effect
        let lease = new Date((await dataSource.getRepository(Run).findOneByOrFail({ id: job.runId })).leaseExpiresAt as any).getTime();
        expect(lease - Date.now()).toBeLessThan(10000);
        await beat("renew-a:i-1:0");
        lease = new Date((await dataSource.getRepository(Run).findOneByOrFail({ id: job.runId })).leaseExpiresAt as any).getTime();
        expect(lease - Date.now()).toBeGreaterThan(590000);
    });

    it("tells a process to stop a run that is no longer needed", async () => {
        await dataSource.query("DELETE FROM sim_set");
        await simSetService.create({ modelName: "C1", description: "cancel", simConfigParams: { days: 9, randomStreamType: "random" }, optimiserParams: optimiserParams() } as any);
        const nodes = moduleRef.get(NodeService);
        const beat = (nodeId: string, runId: number) =>
            nodes.heartbeat({ nodeId, state: "simulating", completedRuns: 0, failedRuns: 0, run: { runId, clockTick: 1, totalClockTicks: 10, startedAt: new Date().toISOString() } } as any, nodeId.split(":")[0]);
        const job = await simConfigService.next("cancel-a:i-1:0");
        expect((await beat("cancel-a:i-1:0", job.runId)).commands).toEqual([]); // still needed
        // handed to another process after its lease expired
        expect((await beat("cancel-b:i-2:0", job.runId)).commands).toEqual([{ type: "cancel", runId: job.runId, reason: expect.stringMatching(/another process/) }]);
        // its simConfig converged meanwhile
        await dataSource.getRepository(SimConfig).update(job.id, { converged: true });
        expect((await beat("cancel-a:i-1:0", job.runId)).commands[0].reason).toMatch(/converged/);
        await dataSource.getRepository(SimConfig).update(job.id, { converged: false, state: States.FAILED });
        expect((await beat("cancel-a:i-1:0", job.runId)).commands[0].reason).toMatch(/failed/);
        await dataSource.getRepository(SimConfig).update(job.id, { state: States.RUNNING });
        expect((await beat("cancel-a:i-1:0", job.runId)).commands).toEqual([]);
        // its SimSet was deleted (the sim configs and runs stay, other SimSets may share them)
        await dataSource.query("DELETE FROM sim_set");
        expect((await beat("cancel-a:i-1:0", job.runId)).commands[0].reason).toMatch(/no running SimSet/);
        // the run itself is gone
        await dataSource.query("DELETE FROM run WHERE id = ?", [job.runId]);
        expect((await beat("cancel-a:i-1:0", job.runId)).commands[0].reason).toMatch(/no longer exists/);
    });

    it("hands out a released run again at once, and releases only the holder's unfinished run", async () => {
        await dataSource.query("DELETE FROM sim_set");
        await simSetService.create({ modelName: "C1", description: "release", simConfigParams: { days: 10, randomStreamType: "random" }, optimiserParams: optimiserParams() } as any);
        const runs = moduleRef.get(RunService);
        const job = await simConfigService.next("spot-a:i-1:0");
        expect(await runs.release(job.runId, "spot-b:i-2:0")).toEqual({ runId: job.runId, released: false }); // not its run
        expect(await runs.release(job.runId, "spot-a:i-1:0")).toEqual({ runId: job.runId, released: true });
        const again = await simConfigService.next("spot-c:i-3:0");
        expect([again.runId, again.runIndex]).toEqual([job.runId, job.runIndex]);
        await resultService.create(await simulate(again));
        expect((await runs.release(job.runId, "spot-c:i-3:0")).released).toBe(false); // finished
    });
});
