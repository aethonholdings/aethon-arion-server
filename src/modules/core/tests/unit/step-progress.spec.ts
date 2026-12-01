import { outlookFrom, estimateDesignPoints } from "../../endpoints/progress/progress.service";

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
