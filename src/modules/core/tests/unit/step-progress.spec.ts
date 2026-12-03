import { outlookFrom, estimateDesignPoints, ProgressService, PROGRESS_CACHE_MS } from "../../endpoints/progress/progress.service";

const limits = { minOrgConfigs: 30, minSimRuns: 10, maxOrgConfigs: 200, maxSimRuns: 1000 };
const row = (ct: number, converged: boolean, orgConfigCount: number, runs: number, convergedRuns: number | null = null) => ({
    ct, converged: converged ? 1 : 0, orgConfigCount, requiredOrgConfigs: null, runs, convergedRuns
});

describe("estimateDesignPoints (step progress)", () => {
    it("uses the step's converged design points as the evidence for the others (SimSet 6, step 0, 2026-12-01)", () => {
        const points = estimateDesignPoints(
            [row(36, true, 200, 75676), row(37, true, 200, 73692), row(38, false, 108, 43096, 250), row(39, false, 30, 0), row(40, false, 30, 0)],
            limits
        );
        const sibling = Math.round((75676 + 73692) / 2);
        expect(points.map((p) => p.expectedRuns)).toEqual([75676, 73692, sibling, sibling, sibling]);
        expect(points[2].fraction).toBeCloseTo(43096 / sibling, 6); // about 58%, no longer stuck at 99%
        expect(points.slice(3).map((p) => p.fraction)).toEqual([0, 0]);
        expect(points.slice(0, 2).map((p) => p.fraction)).toEqual([1, 1]);
    });

    it("falls back to the minimums without converged design points, and never reports an unconverged point as done", () => {
        const [fresh, partly, over] = estimateDesignPoints([row(1, false, 30, 0), row(2, false, 30, 150, 12), row(3, false, 40, 5000)], limits);
        expect(fresh.expectedRuns).toBe(300); // 30 org configs x 10 runs
        expect(partly.expectedRuns).toBe(360); // 30 x 12, from its own converged org configs
        expect(partly.fraction).toBeCloseTo(150 / 360, 6);
        expect(over.fraction).toBe(0.99);
        expect(over.worst).toBe(200 * 1000 - 5000);
    });
});

describe("outlookFrom", () => {
    it("divides the current steps' work by the measured rate, and reports the per-instance and best rates", () => {
        expect(outlookFrom(152090, { results: 2460, instances: 4, windowMinutes: 15 }, { results: 10800, instances: 8 })).toEqual({
            remainingRuns: 152090,
            windowMinutes: 15,
            resultsPerMinute: 164,
            instances: 4,
            resultsPerInstanceMinute: 41,
            minutesAtCurrentRate: 927, // 152,090 / 164
            bestResultsPerMinute: 720,
            bestInstances: 8
        });
    });

    it("has no time to finish without results, and no best rate without history", () => {
        const o = outlookFrom(1000, { results: 0, instances: 0, windowMinutes: 15 }, null);
        expect([o.resultsPerMinute, o.resultsPerInstanceMinute, o.minutesAtCurrentRate, o.bestResultsPerMinute, o.bestInstances]).toEqual([0, null, null, null, null]);
        expect(outlookFrom(0, { results: 30, instances: 1, windowMinutes: 15 }, null).minutesAtCurrentRate).toBeNull();
    });
});

describe("ProgressService snapshot sharing and best rate", () => {
    it("builds once for concurrent callers, reuses the snapshot for PROGRESS_CACHE_MS, then rebuilds", async () => {
        const service = new ProgressService({} as any);
        let builds = 0;
        let release: () => void = () => undefined;
        (service as any).build = () => {
            builds++;
            return new Promise((resolve) => (release = () => resolve({ n: builds } as any)));
        };
        const t = Date.now();
        const a = service.get(t);
        const b = service.get(t);
        release();
        expect([await a, await b]).toEqual([{ n: 1 }, { n: 1 }]);
        expect(await service.get(Date.now() + 1000)).toEqual({ n: 1 });
        const c = service.get(Date.now() + PROGRESS_CACHE_MS + 1);
        release();
        expect(await c).toEqual({ n: 2 });
        expect(builds).toBe(2);
    });

    it("keeps the best window rate of the last day", () => {
        const service = new ProgressService({} as any);
        const t0 = Date.parse("2026-12-01T12:00:00Z");
        expect(service.bestRate({ results: 0, instances: 0 }, t0)).toBeNull();
        expect(service.bestRate({ results: 10800, instances: 8 }, t0)).toEqual({ results: 10800, instances: 8 });
        expect(service.bestRate({ results: 2460, instances: 4 }, t0 + 3600000)).toEqual({ results: 10800, instances: 8 });
        // a day later the 8-instance window has expired
        expect(service.bestRate({ results: 2460, instances: 4 }, t0 + 25 * 3600000)).toEqual({ results: 2460, instances: 4 });
    });
});

describe("Server disk and log levels", () => {
    it("reads free and total bytes of the file system, and null when it cannot", () => {
        const { diskOf, DISK_WARN_BELOW_BYTES } = require("../../endpoints/progress/progress.service");
        expect(diskOf("/", () => ({ bavail: 1000, blocks: 5000, bsize: 4096 }))).toEqual({ freeBytes: 4096000, totalBytes: 20480000, warnBelowBytes: DISK_WARN_BELOW_BYTES });
        expect(diskOf("/", () => ({ bavail: BigInt(3), blocks: BigInt(4), bsize: BigInt(2) })).freeBytes).toBe(6);
        expect(diskOf("/", () => { throw new Error("no"); })).toBeNull();
        expect(DISK_WARN_BELOW_BYTES).toBe(2 * 1024 ** 3);
        expect(diskOf("/").totalBytes).toBeGreaterThan(0); // the real file system
    });

    it("logs no verbose or debug lines in production", () => {
        const { productionLogLevels } = require("../../../../common/utils/log-levels");
        expect(productionLogLevels(true)).toBeUndefined();
        expect(productionLogLevels(false)).toEqual(["log", "warn", "error", "fatal"]);
    });
});
