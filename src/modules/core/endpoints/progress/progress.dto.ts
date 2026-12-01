import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

export class ProgressNodeDTO {
    @ApiProperty({ description: "Machine id the node's key is bound to" }) id: string;
    @ApiPropertyOptional() hostname: string | null;
    @ApiPropertyOptional({ description: "Last request from any process of this machine (written at most once a minute)" })
    lastSeenAt: string | null;
    @ApiProperty({ description: "Seen within the activity window" }) active: boolean;
    @ApiProperty({ description: "Node processes (machine id:instance) that took a run within the activity window" })
    instances: number;
    @ApiProperty({ description: "Results this machine posted within the activity window" }) results: number;
    @ApiProperty() revoked: boolean;
}

export class ProgressActivityDTO {
    @ApiProperty() windowMinutes: number;
    @ApiProperty({ description: "Runs handed out within the window" }) dispatchedRuns: number;
    @ApiProperty({ description: "Results recorded within the window" }) results: number;
    @ApiProperty({ description: "Runs reported failed within the window" }) failedRuns: number;
    @ApiProperty() resultsPerMinute: number;
    @ApiProperty({ description: "Results recorded in the last hour" }) resultsLastHour: number;
    @ApiProperty({ description: "Runs dispatched in the last 30 minutes with no result or failure yet" }) inFlightRuns: number;
    @ApiProperty({ description: "Distinct node processes that took a run within the window" }) activeInstances: number;
    @ApiPropertyOptional({ description: "Average run time of the processes heard from in the last hour (ms)" }) averageRunMs: number | null;
}

export class ProgressProcessDTO {
    @ApiProperty({ description: "<machine id>:<instance>:<process index>" }) id: string;
    @ApiProperty() machineId: string;
    @ApiPropertyOptional() instance: string | null;
    @ApiProperty({ description: "idle, requesting, simulating or posting" }) state: string;
    @ApiPropertyOptional() runId: number | null;
    @ApiPropertyOptional() simConfigId: number | null;
    @ApiPropertyOptional() clockTick: number | null;
    @ApiPropertyOptional() totalClockTicks: number | null;
    @ApiPropertyOptional() runStartedAt: string | null;
    @ApiProperty() completedRuns: number;
    @ApiProperty() failedRuns: number;
    @ApiPropertyOptional() averageRunMs: number | null;
    @ApiPropertyOptional() lastError: string | null;
    @ApiPropertyOptional() memoryMb: number | null;
    @ApiPropertyOptional() version: string | null;
    @ApiProperty() lastHeartbeatAt: string;
    @ApiProperty({ description: "No heartbeat for more than 30 s" }) silent: boolean;
    @ApiProperty({ description: "Runs other node code than the server deployed" }) outdated: boolean;
}

/** Estimated progress of one design point (convergence test) of a SimSet's current step. */
export class StepDesignPointProgressDTO {
    @ApiProperty() convergenceTestId: number;
    @ApiProperty() converged: boolean;
    @ApiProperty({ description: "Estimated share of the design point's work done, 0 to 1 (1 when converged)" }) fraction: number;
    @ApiProperty({ description: "Runs counted so far" }) runs: number;
    @ApiProperty({ description: "Runs expected on present evidence" }) expectedRuns: number;
    @ApiProperty() orgConfigs: number;
}

/**
 * Estimated progress of a SimSet's current step. The total work of a step is not known in advance (design points add
 * org configs and runs until they converge); see estimateDesignPoints for how a design point's expected runs are
 * estimated. A converged design point counts as done.
 */
export class StepProgressDTO {
    @ApiProperty() stepCount: number;
    @ApiPropertyOptional({ description: "The optimiser's step limit, or null" }) maxSteps: number | null;
    @ApiProperty() designPoints: number;
    @ApiProperty() convergedDesignPoints: number;
    @ApiProperty({ description: "Estimated share of the step done, 0 to 1" }) fraction: number;
    @ApiProperty({ description: "Estimated runs still needed" }) remainingRuns: number;
    @ApiProperty({ description: "Results counted in this step so far, all design points" }) results: number;
    @ApiProperty({ description: "Most org configs a design point may use" }) maxOrgConfigs: number;
    @ApiProperty({ description: "Most runs the step could still need (every unconverged design point at the org config and run caps)" }) worstCaseRuns: number;
    @ApiProperty({ description: "Results this SimSet received per minute over the last 5 minutes" }) resultsPerMinute: number;
    @ApiPropertyOptional({ description: "Estimated minutes to finish the step at that rate, or null" }) etaMinutes: number | null;
    @ApiProperty({
        enum: ["running", "waiting", "idle", "pending", "completed", "failed"],
        description: "running: receiving results; waiting: unfinished but receiving none while other SimSets are; idle: unfinished and nothing is receiving results"
    })
    status: string;
    @ApiProperty({ type: StepDesignPointProgressDTO, isArray: true }) points: StepDesignPointProgressDTO[];
}

export class ProgressSimSetDTO {
    @ApiProperty() id: number;
    @ApiProperty() description: string;
    @ApiProperty() state: string;
    @ApiProperty({ description: "Optimiser states (steps) so far" }) steps: number;
    @ApiPropertyOptional() currentStepId: number | null;
    @ApiPropertyOptional() currentStepStatus: string | null;
    @ApiPropertyOptional() currentStepPercentComplete: number | null;
    @ApiProperty() simConfigs: number;
    @ApiProperty() convergedSimConfigs: number;
    @ApiProperty() runningSimConfigs: number;
    @ApiProperty() failedSimConfigs: number;
    @ApiProperty({ description: "Results counted towards convergence" }) results: number;
    @ApiPropertyOptional() lastResultAt: string | null;
    @ApiPropertyOptional({ type: StepProgressDTO, description: "Estimated progress of the current step" }) stepProgress: StepProgressDTO | null;
}

export class ProgressSuggestionDTO {
    @ApiProperty({ description: "Target time to finish the known work (minutes)" }) finishMinutes: number;
    @ApiProperty({ description: "Instances needed to finish it in that time (not capped by the fleet maximum)" }) instances: number;
}

/**
 * The work outstanding and fleet sizes that would finish it in a given time (node plan step 3.3). The work is what is
 * known now: the runs still due for unconverged simulation configurations of running steps, and for org configs a
 * convergence test still has to create. Later optimiser steps are not included, so this is a lower bound.
 */
export class ProgressOutlookDTO {
    @ApiProperty({ description: "Runs still due (estimate)" }) remainingRuns: number;
    @ApiProperty({ description: "Runs a simulation configuration typically needs to converge (this server's data)" }) typicalRunsPerSimConfig: number;
    @ApiProperty({ description: "Node processes per fleet instance (from heartbeats; 4 when unknown)" }) processesPerInstance: number;
    @ApiPropertyOptional({ description: "Average run time used (ms), or null when unknown" }) averageRunMs: number | null;
    @ApiPropertyOptional({ description: "Minutes the work takes with the processes running now, or null" }) minutesAtCurrentRate: number | null;
    @ApiProperty({ type: ProgressSuggestionDTO, isArray: true, description: "Empty when the run time is unknown or there is no work" })
    suggestions: ProgressSuggestionDTO[];
}

export class ProgressDTO {
    @ApiProperty() generatedAt: string;
    @ApiProperty({ type: ProgressActivityDTO }) activity: ProgressActivityDTO;
    @ApiProperty({ type: ProgressNodeDTO, isArray: true }) nodes: ProgressNodeDTO[];
    @ApiProperty({ type: ProgressProcessDTO, isArray: true, description: "Node processes heard from in the last hour" })
    processes: ProgressProcessDTO[];
    @ApiPropertyOptional({ description: "The node code version deployed with the server" }) expectedNodeVersion: string | null;
    @ApiProperty({ type: ProgressSimSetDTO, isArray: true, description: "Running SimSets, and those finished in the last 24 hours" })
    simSets: ProgressSimSetDTO[];
    @ApiProperty({ type: ProgressOutlookDTO }) outlook: ProgressOutlookDTO;
}
