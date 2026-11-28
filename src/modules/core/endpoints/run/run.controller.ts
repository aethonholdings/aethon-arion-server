import { Body, Controller, HttpCode, Param, ParseIntPipe, Post } from "@nestjs/common";
import { ApiBody, ApiOkResponse, ApiParam, ApiTags } from "@nestjs/swagger";
import { IsOptional, IsString, Length } from "class-validator";
import { RunService } from "./run.service";
import { NodeAuth } from "../../../auth/node-auth.decorator";

export class RunReleaseDTO {
    @IsString()
    @Length(1, 255)
    nodeId: string;
}

export class RunFailureDTO {
    @IsOptional()
    @IsString()
    error?: string;
}

@Controller("run")
@ApiTags("Run")
export class RunController {
    constructor(private readonly runService: RunService) {}

    // endpoint through which a node reports that a dispatched run failed
    @Post(":id/failure")
    @NodeAuth()
    @ApiParam({ name: "id", type: Number, description: "The run ticket (runId) returned by GET /sim-config/next", example: 1 })
    @ApiBody({ type: RunFailureDTO, examples: { example1: { value: { error: "Simulation horizon is not a whole number of ticks" } } } })
    @ApiOkResponse({ description: "The run id, the number of failed runs of its simConfig, and whether the simConfig failed" })
    fail(@Param("id", ParseIntPipe) id: number, @Body() body: RunFailureDTO) {
        return this.runService.fail(id, body?.error ?? "unknown error");
    }

    // endpoint through which a node gives back a run it will not finish (e.g. its Spot instance is being reclaimed):
    // the run's lease ends now, so it is handed out again at once
    @Post(":id/release")
    @HttpCode(200)
    @NodeAuth()
    @ApiParam({ name: "id", type: Number, description: "The run ticket (runId)", example: 1 })
    @ApiBody({ type: RunReleaseDTO })
    @ApiOkResponse({ description: "Whether the run was released (false when it is not this process's or has finished)" })
    release(@Param("id", ParseIntPipe) id: number, @Body() body: RunReleaseDTO) {
        return this.runService.release(id, body.nodeId);
    }
}
