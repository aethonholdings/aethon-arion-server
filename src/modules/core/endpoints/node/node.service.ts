import { Injectable, Logger } from "@nestjs/common";
import { DataSource, LessThan } from "typeorm";
import { NodeProcess, Run } from "aethon-arion-db";
import environment from "../../../../../env/environment";
import { HeartbeatDTO, HeartbeatReplyDTO } from "./node.dto";
import { NodeCommandService } from "./node-command.service";

const DAY_MS = 24 * 3600 * 1000;
const PRUNE_EVERY_MS = 10 * 60 * 1000;

/** Node process heartbeats: the latest state of every process, for the Monitor (node plan step 1.3). */
@Injectable()
export class NodeService {
    private _logger: Logger = new Logger(NodeService.name);
    private _lastPrune: number = 0;
    private _expectedVersion: string | null;
    private _leaseSeconds: number;

    constructor(
        private dataSource: DataSource,
        private commands: NodeCommandService
    ) {
        this._expectedVersion = environment().nodes?.expectedVersion ?? null;
        this._leaseSeconds = environment().options.runLeaseSeconds ?? 600;
    }

    /** Records a heartbeat; `machineId` is the authorised node's machine id (from its key). */
    async heartbeat(heartbeat: HeartbeatDTO, machineId?: string): Promise<HeartbeatReplyDTO> {
        const now = new Date();
        const parts = heartbeat.nodeId.split(":");
        const instance = parts.length >= 3 ? parts.slice(1, -1).join(":") : null;
        await this.dataSource.getRepository(NodeProcess).save({
            id: heartbeat.nodeId,
            machineId: machineId ?? parts[0],
            instance,
            state: heartbeat.state,
            runId: heartbeat.run?.runId ?? null,
            simConfigId: heartbeat.run?.simConfigId ?? null,
            clockTick: heartbeat.run?.clockTick ?? null,
            totalClockTicks: heartbeat.run?.totalClockTicks ?? null,
            runStartedAt: heartbeat.run?.startedAt ? new Date(heartbeat.run.startedAt) : null,
            completedRuns: heartbeat.completedRuns,
            failedRuns: heartbeat.failedRuns,
            averageRunMs: heartbeat.averageRunMs ?? null,
            lastError: heartbeat.lastError ? String(heartbeat.lastError).slice(0, 2000) : null,
            memoryMb: heartbeat.memoryMb ?? null,
            version: heartbeat.version ?? null,
            startedAt: heartbeat.startedAt ? new Date(heartbeat.startedAt) : null,
            lastHeartbeatAt: now
        });
        // the run in progress stays this process's: its lease is extended (only while the run is still this process's
        // and has no result; a run handed out again to another process is not taken back)
        if (heartbeat.run?.runId !== undefined && heartbeat.run?.runId !== null) {
            await this.dataSource
                .createQueryBuilder()
                .update(Run)
                .set({ leaseExpiresAt: () => "GREATEST(COALESCE(leaseExpiresAt, NOW()), NOW() + INTERVAL " + Math.round(this._leaseSeconds) + " SECOND)" })
                .where("id = :id AND nodeId = :nodeId AND resultId IS NULL AND failedAt IS NULL", { id: heartbeat.run.runId, nodeId: heartbeat.nodeId })
                .execute();
        }
        if (now.getTime() - this._lastPrune > PRUNE_EVERY_MS) {
            this._lastPrune = now.getTime();
            await this.prune(now);
            await this.commands.prune();
        }
        await this.commands.acknowledge(heartbeat.nodeId, heartbeat.acks);
        const commands: any[] = await this.commands.due(heartbeat.nodeId, instance, heartbeat.startedAt ? new Date(heartbeat.startedAt) : null);
        const cancel = heartbeat.run?.runId !== undefined && heartbeat.run?.runId !== null ? await this._cancelReason(heartbeat.run.runId, heartbeat.nodeId) : null;
        if (cancel) commands.push({ type: "cancel", runId: heartbeat.run!.runId, reason: cancel });
        return { commands, expectedVersion: this._expectedVersion };
    }

    /**
     * Why the process should stop its run, or null to carry on: the run no longer exists, it has a result, it was
     * handed to another process after its lease expired, its simConfig has converged or failed, or no running SimSet
     * needs it any more (deleted, completed or failed).
     */
    private async _cancelReason(runId: number, nodeId: string): Promise<string | null> {
        const [row] = await this.dataSource.query(
            `SELECT r.nodeId, r.resultId, sc.converged, sc.state FROM run r JOIN sim_config sc ON sc.id = r.simConfigId WHERE r.id = ?`,
            [runId]
        );
        if (!row) return "the run no longer exists";
        if (row.resultId !== null && row.resultId !== undefined) return "the run already has a result";
        if (row.nodeId !== nodeId) return "the run was handed to another process after its lease expired";
        if (Number(row.converged) === 1) return "its simulation configuration has converged";
        if (row.state === "failed") return "its simulation configuration has failed";
        // the same rule as job dispatch: some active optimiser state of an active SimSet must still need the run
        const [needed] = await this.dataSource.query(
            `SELECT 1 AS yes FROM run r JOIN sim_config sc ON sc.id = r.simConfigId
             JOIN optimiser_state_convergence_tests_convergence_test link ON link.convergenceTestId = sc.convergenceTestId
             JOIN optimiser_state os ON os.id = link.optimiserStateId JOIN sim_set s ON s.id = os.simSetId
             WHERE r.id = ? AND os.status NOT IN ('completed', 'failed') AND s.state NOT IN ('completed', 'failed') LIMIT 1`,
            [runId]
        );
        if (!needed) return "no running SimSet needs it (deleted, completed or failed)";
        return null;
    }

    /** Removes processes not heard from for a day. */
    async prune(now: Date = new Date()): Promise<number> {
        const result = await this.dataSource.getRepository(NodeProcess).delete({ lastHeartbeatAt: LessThan(new Date(now.getTime() - DAY_MS)) });
        if (result.affected) this._logger.log(`Removed ${result.affected} node processes not heard from for a day`);
        return result.affected ?? 0;
    }

    get expectedVersion(): string | null {
        return this._expectedVersion;
    }
}
