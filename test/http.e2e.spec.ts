import { Test } from "@nestjs/testing";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import * as bodyParser from "body-parser";
import request from "supertest";
import { DataSource } from "typeorm";
import { lastValueFrom } from "rxjs";
import { C1 } from "aethon-arion-c1";
import { DomainTypes, Logger, RandomStreamFactory } from "aethon-arion-pipeline";
import { NodeProcess, Result } from "aethon-arion-db";
import { RootModule } from "../src/modules/root/root.module";
import { SimSetService } from "../src/modules/core/endpoints/sim-set/sim-set.service";
import { AuthService } from "../src/modules/auth/auth.service";
import { SimSetSummaryService } from "../src/modules/core/endpoints/sim-set/sim-set-summary.service";
import { NodeService } from "../src/modules/core/endpoints/node/node.service";
import { ProgressService } from "../src/modules/core/endpoints/progress/progress.service";
import { DefaultExceptionFilter } from "../src/common/filters/default-exception/default-exception.filter";
import { APIRequestInterceptor } from "../src/common/interceptors/api-request/api-request.interceptor";

/** The node protocol over HTTP, with the same global setup as main.ts. */
describe("Node protocol over HTTP (e2e)", () => {
    jest.setTimeout(120000);
    let app: INestApplication;
    let bearer: string; // Authorization header of the authorised test node "http"

    beforeAll(async () => {
        const moduleRef = await Test.createTestingModule({ imports: [RootModule] }).compile();
        app = moduleRef.createNestApplication({ bodyParser: false });
        app.setGlobalPrefix("arion");
        app.use(bodyParser.json({ limit: "50mb" }));
        app.useGlobalPipes(new ValidationPipe({ disableErrorMessages: false }));
        app.useGlobalFilters(new DefaultExceptionFilter());
        app.useGlobalInterceptors(new APIRequestInterceptor());
        await app.init();
        app.get(ProgressService).setCacheMs(0); // each request sees the changes made just before it
        const auth = app.get(AuthService);
        await auth.createUser("http-operator", "http-operator-password");
        bearer = "Bearer " + (await auth.authoriseNode("http", "test", "http-operator", "http-operator-password")).key;
        await app.get(SimSetService).create({
            modelName: "C1",
            description: "http",
            optimiserParams: {
                init: { type: "random" },
                parameterSpace: [
                    { id: "spans", domain: { type: DomainTypes.DISCRETE, optimise: true, min: 1, max: 2, derivativeStepSize: 1 } }
                ],
                iterations: { learningRate: 1, tolerance: 0.0001, max: 10 }
            }
        } as any);
    });

    afterAll(async () => {
        await app.close();
    });

    it("hands out run tickets and records results idempotently", async () => {
        const next = await request(app.getHttpServer()).get("/arion/sim-config/next").set("Authorization", bearer).query({ nodeId: "http" });
        expect(next.status).toBe(200);
        const job = next.body.payload;
        expect(Number.isInteger(job.runId)).toBe(true);
        expect(Number.isInteger(job.runIndex)).toBe(true);

        const result = await lastValueFrom(
            C1.run$(job, RandomStreamFactory.seeded(...job.seedKeys), new Logger(), "http")
        );
        const body = JSON.parse(JSON.stringify(result));
        const first = await request(app.getHttpServer()).post("/arion/result").set("Authorization", bearer).send(body);
        expect(first.status).toBe(201);
        const second = await request(app.getHttpServer()).post("/arion/result").set("Authorization", bearer).send(body);
        expect(second.status).toBe(201);
        expect(second.body.payload.id).toBe(first.body.payload.id);
        const stored = await app.get(DataSource).getRepository(Result).findOneByOrFail({ id: first.body.payload.id });
        expect(stored.runId).toBe(job.runId);
    });

    it("rejects a result whose run ticket belongs to another simConfig", async () => {
        const next = await request(app.getHttpServer()).get("/arion/sim-config/next").set("Authorization", bearer).query({ nodeId: "http" });
        const job = next.body.payload;
        const result = await lastValueFrom(
            C1.run$(job, RandomStreamFactory.seeded(...job.seedKeys), new Logger(), "http")
        );
        const body = { ...JSON.parse(JSON.stringify(result)), runId: 999999 };
        const response = await request(app.getHttpServer()).post("/arion/result").set("Authorization", bearer).send(body);
        expect(response.status).toBe(400);
    });

    it("lists SimSets with whitelisted filters only", async () => {
        const all = await request(app.getHttpServer()).get("/arion/sim-set");
        expect(all.status).toBe(200);
        expect(all.body.payload.length).toBeGreaterThan(0);
        expect(all.body.payload[0].optimiserStates).toBeUndefined();
        const filtered = await request(app.getHttpServer()).get("/arion/sim-set").query({ state: "completed" });
        expect(filtered.status).toBe(200);
        expect(filtered.body.payload.every((s: any) => s.state === "completed")).toBe(true);
        const injected = await request(app.getHttpServer())
            .get("/arion/sim-set")
            .query({ "relations[optimiserStates]": "true" });
        expect(injected.status).toBe(400);
    });

    it("serves lean org configs by agent count and running (no tensors), matching the full ones", async () => {
        const summary = (await request(app.getHttpServer()).get("/arion/org-config/summary")).body.payload;
        const agentCount = summary.find((x: any) => x.orgConfigCount > 0).agentCount;
        const lean = (await request(app.getHttpServer()).get(`/arion/org-config/agent-count/${agentCount}`)).body.payload;
        const full = (await request(app.getHttpServer()).get(`/arion/org-config/agent-count/${agentCount}`).query({ full: "true" })).body.payload;
        expect(lean.length).toBe(full.length);
        expect(lean.length).toBeGreaterThan(0);
        const byId = new Map(full.map((o: any) => [o.id, o]));
        for (const o of lean) {
            const f: any = byId.get(o.id);
            expect(o.agentCount).toBe(agentCount);
            expect(o.configuratorParams.hash).toBe(f.configuratorParams.hash);
            expect(o.simConfigs.map((sc: any) => [sc.id, sc.state, sc.avgPerformance]).sort()).toEqual(
                f.simConfigs.map((sc: any) => [sc.id, sc.state, sc.avgPerformance ?? null]).sort()
            );
            expect(Object.keys(o).sort()).toEqual(["agentCount", "configuratorParams", "id", "simConfigs"]);
        }
        expect(JSON.stringify(full).length).toBeGreaterThan(JSON.stringify(lean).length);
        const running = (await request(app.getHttpServer()).get("/arion/org-config/running")).body.payload;
        const runningFull = (await request(app.getHttpServer()).get("/arion/org-config/running").query({ full: "1" })).body.payload;
        expect(running.map((o: any) => o.id).sort()).toEqual(runningFull.map((o: any) => o.id).sort());
        expect(running.every((o: any) => o.simConfigs.some((sc: any) => sc.state === "running"))).toBe(true);
    });

    it("rejects non-numeric ids and returns 404 for deleting a missing record", async () => {
        expect((await request(app.getHttpServer()).get("/arion/org-config/agent-count/abc")).status).toBe(400);
        expect((await request(app.getHttpServer()).delete("/arion/sim-config/999999")).status).toBe(404);
    });

    it("returns numeric org config summaries", async () => {
        const summary = await request(app.getHttpServer()).get("/arion/org-config/summary");
        expect(summary.status).toBe(200);
        for (const row of summary.body.payload) expect(typeof row.orgConfigCount).toBe("number");
    });

    it("accepts a node's failure report for a run and 404s an unknown run", async () => {
        const job = (await request(app.getHttpServer()).get("/arion/sim-config/next").set("Authorization", bearer).query({ nodeId: "http" })).body.payload;
        const response = await request(app.getHttpServer()).post(`/arion/run/${job.runId}/failure`).set("Authorization", bearer).send({ error: "boom" });
        expect(response.status).toBe(201);
        expect(response.body.payload.failedRuns).toBe(1);
        expect((await request(app.getHttpServer()).post("/arion/run/999999/failure").set("Authorization", bearer).send({ error: "x" })).status).toBe(404);
    });

    it("returns 404 for a missing record", async () => {
        const response = await request(app.getHttpServer()).get("/arion/sim-config/999999");
        expect(response.status).toBe(404);
    });

    it("reports progress: throughput, active nodes and SimSet convergence", async () => {
        // by now this suite has dispatched runs, recorded a result and a failure for the authorised node "http"
        const response = await request(app.getHttpServer()).get("/arion/progress");
        expect(response.status).toBe(200);
        const progress = response.body.payload;
        expect(progress.activity.windowMinutes).toBe(5);
        expect(progress.activity.results).toBeGreaterThanOrEqual(1);
        expect(progress.activity.failedRuns).toBeGreaterThanOrEqual(1);
        expect(progress.activity.dispatchedRuns).toBeGreaterThanOrEqual(progress.activity.results + progress.activity.failedRuns);
        expect(progress.activity.resultsPerMinute).toBeCloseTo(progress.activity.results / 5, 1);
        expect(progress.activity.resultsLastHour).toBeGreaterThanOrEqual(progress.activity.results);
        expect(progress.activity.activeInstances).toBeGreaterThanOrEqual(1);
        const node = progress.nodes.find((n: any) => n.id === "http");
        expect(node).toEqual(jasmineLike({ hostname: "test", active: true, revoked: false }));
        expect(node.instances).toBeGreaterThanOrEqual(1);
        expect(node.results).toBeGreaterThanOrEqual(1);
        const simSet = progress.simSets.find((s: any) => s.description === "http");
        expect(simSet.state).not.toBe("completed");
        expect(simSet.steps).toBeGreaterThanOrEqual(1);
        expect(simSet.simConfigs).toBeGreaterThan(0);
        expect(simSet.results).toBeGreaterThanOrEqual(1);
        expect(simSet.convergedSimConfigs + simSet.runningSimConfigs + simSet.failedSimConfigs).toBeLessThanOrEqual(simSet.simConfigs);
        expect(new Date(simSet.lastResultAt).getTime()).toBeGreaterThan(Date.now() - 10 * 60000);
        // the outlook: the current steps' remaining work (the sum of the step estimates) and the measured rate
        const outlook = progress.outlook;
        const unfinished = progress.simSets.filter((s: any) => s.state !== "completed" && s.state !== "failed");
        expect(outlook.remainingRuns).toBe(unfinished.reduce((a: number, s: any) => a + (s.stepProgress?.remainingRuns ?? 0), 0));
        expect(outlook.windowMinutes).toBe(15);
        expect(outlook.instances).toBeGreaterThanOrEqual(1);
        expect(outlook.resultsPerMinute).toBeGreaterThan(0);
        expect(outlook.resultsPerInstanceMinute).toBeCloseTo(outlook.resultsPerMinute / outlook.instances, 1);
        expect(outlook.bestResultsPerMinute).toBeGreaterThanOrEqual(outlook.resultsPerMinute);
        expect(outlook.bestInstances).toBeGreaterThanOrEqual(1);
        expect(new Date(progress.activity.lastResultAt).getTime()).toBeGreaterThan(Date.now() - 10 * 60000);
        // the server's disk, for the Monitor's warning
        expect(progress.disk.totalBytes).toBeGreaterThan(progress.disk.freeBytes);
        expect(progress.disk.warnBelowBytes).toBe(2 * 1024 ** 3);

        // step progress: the running SimSet's current step, estimated from its design points
        const sp = simSet.stepProgress;
        expect(sp).toEqual(jasmineLike({ stepCount: expect.any(Number), designPoints: expect.any(Number) }));
        expect(sp.designPoints).toBeGreaterThan(0);
        expect(sp.points.length).toBe(sp.designPoints);
        expect(sp.fraction).toBeGreaterThanOrEqual(0);
        expect(sp.fraction).toBeLessThanOrEqual(1);
        expect(sp.convergedDesignPoints).toBe(sp.points.filter((p: any) => p.converged).length);
        expect(["running", "waiting", "idle", "pending"]).toContain(sp.status);
        expect(sp.maxSteps).toBe(10); // the http SimSet's iteration limit
        for (const point of sp.points) {
            // converged: done; otherwise runs so far over the runs expected on present evidence (below 1)
            if (point.converged) expect(point.fraction).toBe(1);
            else expect(point.fraction).toBeCloseTo(Math.min(0.99, point.runs / point.expectedRuns), 6);
            expect(point.expectedRuns).toBeGreaterThanOrEqual(point.runs);
        }
        expect(sp.remainingRuns).toBe(sp.points.filter((p: any) => !p.converged).reduce((a: number, p: any) => a + p.expectedRuns - p.runs, 0));
        expect(sp.results).toBe(sp.points.reduce((a: number, p: any) => a + p.runs, 0));
        expect(sp.maxOrgConfigs).toBeGreaterThan(0);
        // the SimSet page's endpoint gives the same step
        const one = (await request(app.getHttpServer()).get(`/arion/progress/sim-set/${simSet.id}`)).body.payload;
        expect([one.stepCount, one.designPoints, one.convergedDesignPoints]).toEqual([sp.stepCount, sp.designPoints, sp.convergedDesignPoints]);
        expect((await request(app.getHttpServer()).get("/arion/progress/sim-set/999999")).status).toBe(404);
    });

    it("reports no fleet when the server manages none, and resizes only through POST /fleet/scale", async () => {
        const fleet = await request(app.getHttpServer()).get("/arion/fleet");
        expect(fleet.status).toBe(200);
        expect(fleet.body.payload).toEqual({ enabled: false });
        expect((await request(app.getHttpServer()).post("/arion/fleet/scale").send({ desired: 2 })).status).toBe(404);
        expect((await request(app.getHttpServer()).post("/arion/fleet/scale").send({ desired: -1 })).status).toBe(400);
        expect((await request(app.getHttpServer()).put("/arion/fleet").send({ desired: 2 })).status).toBe(404);
    });

    it("records node process heartbeats under the authorised machine and prunes silent processes", async () => {
        const post = (body: any, auth: string | null = bearer) => {
            const r = request(app.getHttpServer()).post("/arion/node/heartbeat");
            return (auth ? r.set("Authorization", auth) : r).send(body);
        };
        const beat = (overrides: any = {}) => ({
            nodeId: "http:i-0abc:1", state: "simulating", completedRuns: 3, failedRuns: 1, averageRunMs: 1500, memoryMb: 120,
            version: "abc1234", startedAt: "2026-11-28T10:00:00.000Z",
            run: { runId: 5, simConfigId: 2, clockTick: 40, totalClockTicks: 96, startedAt: "2026-11-28T10:05:00.000Z" }, ...overrides
        });
        const first = await post(beat());
        expect(first.status).toBe(200);
        // no commands queued (a cancel for run 5 appears when the database holds no such run: not this test's concern)
        expect(first.body.payload.expectedVersion).toBeNull();
        expect(first.body.payload.commands.filter((c: any) => c.type !== "cancel")).toEqual([]);
        const repo = app.get(DataSource).getRepository(NodeProcess);
        let row = await repo.findOneByOrFail({ id: "http:i-0abc:1" });
        expect([row.machineId, row.instance, row.state, row.runId, row.clockTick, row.totalClockTicks, row.version]).toEqual(["http", "i-0abc", "simulating", 5, 40, 96, "abc1234"]);
        // the Monitor's progress lists the process, heard from just now and running the expected code
        const progress = (await request(app.getHttpServer()).get("/arion/progress")).body.payload;
        const listed = progress.processes.find((p: any) => p.id === "http:i-0abc:1");
        expect(listed).toEqual(jasmineLike({ machineId: "http", instance: "i-0abc", state: "simulating", runId: 5, clockTick: 40, totalClockTicks: 96, silent: false, outdated: false }));
        expect(progress.activity.averageRunMs).toBe(1500);
        expect(progress.expectedNodeVersion).toBeNull();
        // the next heartbeat replaces the row
        expect((await post(beat({ state: "idle", run: null, completedRuns: 4 }))).status).toBe(200);
        row = await repo.findOneByOrFail({ id: "http:i-0abc:1" });
        expect([row.state, row.runId, row.completedRuns]).toEqual(["idle", null, 4]);
        // refused: no key, another machine's id, an unknown state
        expect((await post(beat(), null)).status).toBe(401);
        expect((await post(beat({ nodeId: "other:i-1:0" }))).status).toBe(403);
        expect((await post(beat({ state: "sleeping" }))).status).toBe(400);
        // a process not heard from for over 30 s is silent
        await repo.update({ id: "http:i-0abc:1" }, { lastHeartbeatAt: new Date(Date.now() - 60 * 1000) });
        const later = (await request(app.getHttpServer()).get("/arion/progress")).body.payload;
        expect(later.processes.find((p: any) => p.id === "http:i-0abc:1").silent).toBe(true);
        // processes not heard from for a day are removed
        await repo.update({ id: "http:i-0abc:1" }, { lastHeartbeatAt: new Date(Date.now() - 25 * 3600 * 1000) });
        expect(await app.get(NodeService).prune()).toBe(1);
        expect(await repo.findOneBy({ id: "http:i-0abc:1" })).toBeNull();
    });

    it("delivers remote commands to the processes they address, resends until acknowledged, and counts acknowledgements", async () => {
        const beat = (nodeId: string, acks?: any[]) =>
            request(app.getHttpServer())
                .post("/arion/node/heartbeat")
                .set("Authorization", bearer)
                .send({ nodeId, state: "idle", completedRuns: 0, failedRuns: 0, ...(acks ? { acks } : {}) });
        const queue = (body: any) => request(app.getHttpServer()).post("/arion/node/command").send(body);
        const types = (response: any) => response.body.payload.commands.map((c: any) => `${c.type}:${c.id}`);

        const pause = (await queue({ type: "pause", scope: "process", target: "http:i-cmd:0" })).body.payload;
        const scale = (await queue({ type: "set-processes", scope: "instance", target: "i-cmd", processes: 2 })).body.payload;
        expect([pause.delivered, pause.acknowledged]).toEqual([0, 0]);
        expect(scale.args).toEqual({ processes: 2 });
        // refused: unknown type, a target missing, set-processes on one process, a size out of range
        expect((await queue({ type: "explode", scope: "fleet" })).status).toBe(400);
        expect((await queue({ type: "pause", scope: "process" })).status).toBe(400);
        expect((await queue({ type: "set-processes", scope: "process", target: "x", processes: 2 })).status).toBe(400);
        expect((await queue({ type: "set-processes", scope: "instance", target: "i-cmd", processes: 0 })).status).toBe(400);

        // process 0 gets both, process 1 of the same instance only the instance command, another instance neither
        expect(types(await beat("http:i-cmd:0"))).toEqual([`pause:${pause.id}`, `set-processes:${scale.id}`]);
        expect(types(await beat("http:i-cmd:1"))).toEqual([`set-processes:${scale.id}`]);
        expect(types(await beat("http:i-other:0"))).toEqual([]);
        // not sent again at once; acknowledged commands never again
        expect(types(await beat("http:i-cmd:0", [{ commandId: pause.id, ok: true }, { commandId: scale.id, ok: false, message: "not under pm2" }]))).toEqual([]);
        const dataSource = app.get(DataSource);
        // an unacknowledged delivery is resent after 30 s
        await dataSource.query("UPDATE node_command_delivery SET deliveredAt = NOW() - INTERVAL 60 SECOND WHERE processId = 'http:i-cmd:1'");
        await dataSource.query("UPDATE node_command_delivery SET deliveredAt = NOW() - INTERVAL 60 SECOND WHERE processId = 'http:i-cmd:0'");
        expect(types(await beat("http:i-cmd:0"))).toEqual([]);
        expect(types(await beat("http:i-cmd:1"))).toEqual([`set-processes:${scale.id}`]);

        const listed = (await request(app.getHttpServer()).get("/arion/node/command")).body.payload;
        const byId = (id: number) => listed.find((c: any) => c.id === id);
        expect([byId(pause.id).delivered, byId(pause.id).acknowledged, byId(pause.id).failed]).toEqual([1, 1, 0]);
        expect([byId(scale.id).delivered, byId(scale.id).acknowledged, byId(scale.id).failed, byId(scale.id).lastFailure]).toEqual([2, 1, 1, "not under pm2"]);

        // a restart is not sent again to the process it restarted (started after the command)
        const restart = (await queue({ type: "restart", scope: "process", target: "http:i-cmd:2" })).body.payload;
        const restarted = await request(app.getHttpServer())
            .post("/arion/node/heartbeat")
            .set("Authorization", bearer)
            .send({ nodeId: "http:i-cmd:2", state: "idle", completedRuns: 0, failedRuns: 0, startedAt: new Date(Date.now() + 5000).toISOString() });
        expect(types(restarted)).toEqual([`set-processes:${scale.id}`]); // the instance command still applies
        expect(types(await beat("http:i-cmd:2"))).toEqual([`restart:${restart.id}`]);

        // a fleet command reaches every process; an expired command none
        const resume = (await queue({ type: "resume", scope: "fleet" })).body.payload;
        expect(types(await beat("http:i-other:0"))).toEqual([`resume:${resume.id}`]);
        await dataSource.query("UPDATE node_command SET expiresAt = NOW() - INTERVAL 1 SECOND WHERE id = ?", [resume.id]);
        expect(types(await beat("http:i-other:1"))).toEqual([]);
        await dataSource.query("DELETE FROM node_command_delivery");
        await dataSource.query("DELETE FROM node_command");
    });

    it("serves a slim SimSet summary that matches the full SimSet, cached until its version changes", async () => {
        const dataSource = app.get(DataSource);
        const [{ id }] = await dataSource.query("SELECT id FROM sim_set WHERE description = 'http' ORDER BY id DESC LIMIT 1");
        const full = await request(app.getHttpServer()).get(`/arion/sim-set/${id}`);
        const slim = await request(app.getHttpServer()).get(`/arion/sim-set/${id}/summary`);
        expect(slim.status).toBe(200);
        const f = full.body.payload, s = slim.body.payload;
        // the same SimSet, steps, design points and sim configs, with the same figures
        expect([s.id, s.modelName, s.optimiserName, s.state, s.currentOptimiserStateId]).toEqual([f.id, f.modelName, f.optimiserName, f.state, f.currentOptimiserStateId]);
        expect(s.optimiserParams).toEqual(f.optimiserParams);
        expect(s.simConfigParams.seed).toEqual(f.simConfigParams.seed);
        const flat = (x: any) =>
            x.optimiserStates
                .flatMap((o: any) => o.convergenceTests.map((ct: any) => ({ o: o.id, step: o.stepCount, ct: ct.id, hash: ct.configuratorParams.hash, sc: ct.simConfigs.map((c: any) => [c.id, c.orgConfigId, c.runCount, c.avgPerformance, c.state, c.orgConfig.replicate]).sort() })))
                .sort((a: any, b: any) => a.o - b.o || a.ct - b.ct);
        expect(flat(s)).toEqual(flat(f));
        expect(s.optimiserStates.map((o: any) => o.optimiserData)).toEqual(f.optimiserStates.map((o: any) => o.optimiserData));
        // without the org configs' agent tensors, so much smaller
        const anySimConfig = s.optimiserStates[0].convergenceTests[0].simConfigs[0];
        expect(Object.keys(anySimConfig.orgConfig).sort()).toEqual(["agentCount", "configuratorParams", "id", "replicate"]);
        expect(JSON.stringify(s).length).toBeLessThan(JSON.stringify(f).length / 2);

        // version: stable while nothing changes, and a repeat request is served from the cache
        const service = app.get(SimSetSummaryService);
        const v1 = (await request(app.getHttpServer()).get(`/arion/sim-set/${id}/version`)).body.payload;
        expect(v1).toEqual({ id, state: s.state, version: s.version });
        const before = service.stats;
        await request(app.getHttpServer()).get(`/arion/sim-set/${id}/summary`);
        expect(service.stats.hits).toBe(before.hits + 1);
        expect(service.stats.builds).toBe(before.builds);
        // a change to a sim config (e.g. a new result) changes the version and rebuilds the summary
        const scId = anySimConfig.id;
        await dataSource.query("UPDATE sim_config SET runCount = runCount + 1 WHERE id = ?", [scId]);
        const v2 = (await request(app.getHttpServer()).get(`/arion/sim-set/${id}/version`)).body.payload;
        expect(v2.version).not.toBe(v1.version);
        const rebuilt = (await request(app.getHttpServer()).get(`/arion/sim-set/${id}/summary`)).body.payload;
        expect(service.stats.builds).toBe(before.builds + 1);
        const changed = rebuilt.optimiserStates.flatMap((o: any) => o.convergenceTests).flatMap((ct: any) => ct.simConfigs).find((c: any) => c.id === scId);
        expect(changed.runCount).toBe(anySimConfig.runCount + 1);
        await dataSource.query("UPDATE sim_config SET runCount = runCount - 1 WHERE id = ?", [scId]);
        // unknown SimSet
        expect((await request(app.getHttpServer()).get("/arion/sim-set/999999/summary")).status).toBe(404);
        expect((await request(app.getHttpServer()).get("/arion/sim-set/999999/version")).status).toBe(404);
    });

    it("returns lean results by default and complete ones on request", async () => {
        const dataSource = app.get(DataSource);
        const [{ simConfigId }] = await dataSource.query("SELECT simConfigId FROM result ORDER BY id DESC LIMIT 1");
        const lean = (await request(app.getHttpServer()).get(`/arion/sim-config/${simConfigId}/result`)).body.payload;
        expect(lean.length).toBeGreaterThan(0);
        expect(lean[0]).toEqual(jasmineLike({ simConfigId, performance: expect.any(Number), durationSec: expect.any(Number), agentCount: expect.any(Number) }));
        expect(lean[0].configuratorParams).toBeDefined();
        for (const heavy of ["priorityTensor", "agentStates", "plant", "board", "simConfig"]) expect(lean[0][heavy]).toBeUndefined();
        const full = (await request(app.getHttpServer()).get(`/arion/sim-config/${simConfigId}/result`).query({ full: "true" })).body.payload;
        expect(full.length).toBe(lean.length);
        expect(full[0].priorityTensor).toBeDefined();
        expect(full[0].simConfig.orgConfig).toBeDefined();
        expect(full.map((r: any) => r.performance).sort()).toEqual(lean.map((r: any) => r.performance).sort());
    });
});

const jasmineLike = (fields: object) => expect.objectContaining(fields);
