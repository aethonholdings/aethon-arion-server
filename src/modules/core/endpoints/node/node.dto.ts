import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsOptional, IsString, Length, Max, Min, ValidateNested } from "class-validator";

export class HeartbeatRunDTO {
    @ApiPropertyOptional() @IsOptional() @IsInt() runId?: number;
    @ApiPropertyOptional() @IsOptional() @IsInt() simConfigId?: number;
    @ApiProperty() @IsInt() @Min(0) clockTick: number;
    @ApiProperty() @IsInt() @Min(0) totalClockTicks: number;
    @ApiProperty() @IsISO8601() startedAt: string;
}

/** A node process's heartbeat (sent every 10 s). */
export class HeartbeatDTO {
    @ApiProperty({ description: "The process's node id, <machine id>:<instance>:<process index>" })
    @IsString()
    @Length(1, 255)
    nodeId: string;

    @ApiProperty({ enum: ["idle", "requesting", "simulating", "posting", "backing-off", "draining", "paused", "drained"] })
    @IsIn(["idle", "requesting", "simulating", "posting", "backing-off", "draining", "paused", "drained"])
    state: string;

    @ApiPropertyOptional({ type: HeartbeatRunDTO })
    @IsOptional()
    @ValidateNested()
    @Type(() => HeartbeatRunDTO)
    run?: HeartbeatRunDTO | null;

    @ApiProperty() @IsInt() @Min(0) completedRuns: number;
    @ApiProperty() @IsInt() @Min(0) failedRuns: number;
    @ApiPropertyOptional() @IsOptional() @IsInt() averageRunMs?: number | null;
    @ApiPropertyOptional() @IsOptional() @IsString() lastError?: string | null;
    @ApiPropertyOptional() @IsOptional() @IsInt() memoryMb?: number;
    @ApiPropertyOptional({ description: "The node code's git commit" }) @IsOptional() @IsString() @Length(0, 64) version?: string;
    @ApiPropertyOptional() @IsOptional() @IsISO8601() startedAt?: string;

    @ApiPropertyOptional({ type: () => NodeCommandAckDTO, isArray: true, description: "Acknowledgements of commands received earlier" })
    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => NodeCommandAckDTO)
    acks?: NodeCommandAckDTO[];
}

/** A process's acknowledgement of a command. */
export class NodeCommandAckDTO {
    @ApiProperty() @IsInt() commandId: number;
    @ApiProperty() @IsBoolean() ok: boolean;
    @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 500) message?: string;
}

/** A command for node processes, queued from the Monitor (node plan step 3.1). */
export class NodeCommandCreateDTO {
    @ApiProperty({ enum: ["pause", "resume", "drain", "restart", "set-processes"] })
    @IsIn(["pause", "resume", "drain", "restart", "set-processes"])
    type: string;

    @ApiProperty({ enum: ["process", "instance", "fleet"] })
    @IsIn(["process", "instance", "fleet"])
    scope: string;

    @ApiPropertyOptional({ description: "The node process id (scope process) or the instance id (scope instance)" })
    @IsOptional()
    @IsString()
    @Length(1, 255)
    target?: string;

    @ApiPropertyOptional({ description: "set-processes: node processes per instance" })
    @IsOptional()
    @IsInt()
    @Min(1)
    @Max(64)
    processes?: number;
}

export class NodeCommandDTO {
    @ApiProperty() id: number;
    @ApiProperty() type: string;
    @ApiProperty() scope: string;
    @ApiPropertyOptional() target: string | null;
    @ApiPropertyOptional() args: any;
    @ApiProperty() createdAt: string;
    @ApiProperty() expiresAt: string;
    @ApiProperty({ description: "Processes the command was sent to" }) delivered: number;
    @ApiProperty({ description: "Processes that acknowledged it" }) acknowledged: number;
    @ApiProperty({ description: "Processes that reported it failed" }) failed: number;
    @ApiPropertyOptional() lastFailure: string | null;
}

export class HeartbeatReplyDTO {
    @ApiProperty({ description: "Commands for the process, e.g. { type: \"cancel\", runId, reason } to stop a run no longer needed", isArray: true })
    commands: any[];
    @ApiPropertyOptional({ description: "The node code commit deployed with the server; a process running another is outdated" })
    expectedVersion: string | null;
}
