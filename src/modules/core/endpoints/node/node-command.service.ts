import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { DataSource } from "typeorm";
import { NodeCommand, NodeCommandDelivery } from "aethon-arion-db";
import { NodeCommandAckDTO, NodeCommandCreateDTO, NodeCommandDTO } from "./node.dto";

/** Command types a node process understands (node plan step 3.1). */
export const NODE_COMMAND_TYPES = ["pause", "resume", "drain", "restart", "set-processes"] as const;
export const NODE_COMMAND_SCOPES = ["process", "instance", "fleet"] as const;

/** How long a command waits for the processes it addresses. */
export const COMMAND_TTL_MINUTES = 10;
/** An unacknowledged command is sent again after this long (a heartbeat reply can be lost). */
export const RESEND_AFTER_SECONDS = 30;

/**
 * Remote commands for node processes: queued from the analyst, delivered in heartbeat replies to every process they
 * address (resent until acknowledged), and acknowledged in later heartbeats.
 */
@Injectable()
export class NodeCommandService {
    private _logger: Logger = new Logger(NodeCommandService.name);

    constructor(private dataSource: DataSource) {}

    async create(dto: NodeCommandCreateDTO): Promise<NodeCommandDTO> {
        if (!NODE_COMMAND_TYPES.includes(dto.type as any)) throw new BadRequestException(`Unknown command ${dto.type}`);
        if (!NODE_COMMAND_SCOPES.includes(dto.scope as any)) throw new BadRequestException(`Unknown scope ${dto.scope}`);
        if (dto.scope !== "fleet" && !dto.target) throw new BadRequestException(`A ${dto.scope} command needs a target`);
        let args: any = null;
        if (dto.type === "set-processes") {
            if (dto.scope === "process") throw new BadRequestException("set-processes applies to an instance or the fleet");
            if (!Number.isInteger(dto.processes) || (dto.processes as number) < 1 || (dto.processes as number) > 64) {
                throw new BadRequestException("processes must be a whole number from 1 to 64");
            }
            args = { processes: dto.processes };
        }
        const command = await this.dataSource.getRepository(NodeCommand).save({
            type: dto.type,
            scope: dto.scope,
            target: dto.scope === "fleet" ? null : (dto.target as string),
            args,
            expiresAt: new Date(Date.now() + COMMAND_TTL_MINUTES * 60000)
        });
        this._logger.log(`Command ${command.id}: ${dto.type} for ${dto.scope}${command.target ? " " + command.target : ""}`);
        return (await this.list([command.id]))[0];
    }

    /** Recent commands (the last day) with their delivery counts, newest first. */
    async list(ids?: number[]): Promise<NodeCommandDTO[]> {
        const rows = await this.dataSource.query(
            `SELECT c.*, COUNT(d.processId) AS delivered, SUM(d.acknowledgedAt IS NOT NULL) AS acknowledged,
                    SUM(d.ok = 0) AS failed, MAX(CASE WHEN d.ok = 0 THEN d.message END) AS lastFailure
             FROM node_command c LEFT JOIN node_command_delivery d ON d.commandId = c.id
             WHERE ${ids ? "c.id IN (?)" : "c.createdAt > NOW() - INTERVAL 1 DAY"}
             GROUP BY c.id ORDER BY c.id DESC LIMIT 100`,
            ids ? [ids] : []
        );
        return rows.map((r: any) => ({
            id: Number(r.id),
            type: r.type,
            scope: r.scope,
            target: r.target ?? null,
            args: typeof r.args === "string" ? JSON.parse(r.args) : (r.args ?? null),
            createdAt: new Date(r.createdAt).toISOString(),
            expiresAt: new Date(r.expiresAt).toISOString(),
            delivered: Number(r.delivered ?? 0),
            acknowledged: Number(r.acknowledged ?? 0),
            failed: Number(r.failed ?? 0),
            lastFailure: r.lastFailure ?? null
        }));
    }

    /** Records acknowledgements sent in a heartbeat. */
    async acknowledge(processId: string, acks: NodeCommandAckDTO[] | undefined): Promise<void> {
        for (const ack of acks ?? []) {
            await this.dataSource
                .createQueryBuilder()
                .update(NodeCommandDelivery)
                .set({ acknowledgedAt: () => "NOW()", ok: !!ack.ok, message: ack.message ? String(ack.message).slice(0, 500) : null })
                .where("commandId = :commandId AND processId = :processId AND acknowledgedAt IS NULL", { commandId: ack.commandId, processId })
                .execute();
        }
    }

    /**
     * The commands due to a process: unexpired, addressed to it (directly, by its instance, or to the fleet) and
     * not yet acknowledged by it (resent after RESEND_AFTER_SECONDS); each is recorded as delivered. A restart is
     * not sent to a process started after the command (it is the restarted process).
     */
    async due(processId: string, instance: string | null, startedAt?: Date | null): Promise<{ type: string; id: number; args: any }[]> {
        const rows = await this.dataSource.query(
            `SELECT c.id, c.type, c.args FROM node_command c
             LEFT JOIN node_command_delivery d ON d.commandId = c.id AND d.processId = ?
             WHERE c.expiresAt > NOW()
               AND (c.scope = 'fleet' OR (c.scope = 'process' AND c.target = ?) OR (c.scope = 'instance' AND c.target = ?))
               AND (d.commandId IS NULL OR (d.acknowledgedAt IS NULL AND d.deliveredAt < NOW() - INTERVAL ? SECOND))
               AND NOT (c.type = 'restart' AND ? IS NOT NULL AND ? > c.createdAt)
             ORDER BY c.id`,
            [processId, processId, instance ?? "", RESEND_AFTER_SECONDS, startedAt ?? null, startedAt ?? null]
        );
        for (const row of rows) {
            await this.dataSource.query(
                `INSERT INTO node_command_delivery (commandId, processId, deliveredAt) VALUES (?, ?, NOW())
                 ON DUPLICATE KEY UPDATE deliveredAt = NOW()`,
                [row.id, processId]
            );
        }
        return rows.map((r: any) => ({ type: r.type, id: Number(r.id), args: typeof r.args === "string" ? JSON.parse(r.args) : (r.args ?? null) }));
    }

    /** Removes commands older than a day with their deliveries. */
    async prune(): Promise<void> {
        await this.dataSource.query(
            `DELETE d FROM node_command_delivery d JOIN node_command c ON c.id = d.commandId WHERE c.createdAt < NOW() - INTERVAL 1 DAY`
        );
        await this.dataSource.query(`DELETE FROM node_command WHERE createdAt < NOW() - INTERVAL 1 DAY`);
    }
}
