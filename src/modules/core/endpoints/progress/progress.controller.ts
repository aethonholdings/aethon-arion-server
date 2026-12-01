import { Controller, Get, Param, ParseIntPipe } from "@nestjs/common";
import { ApiOkResponse, ApiParam, ApiTags } from "@nestjs/swagger";
import { ProgressService } from "./progress.service";
import { ProgressDTO, StepProgressDTO } from "./progress.dto";

@Controller("progress")
@ApiTags("Progress")
export class ProgressController {
    constructor(private readonly progressService: ProgressService) {}

    // endpoint that returns a snapshot of the work in progress, for monitoring
    @Get()
    @ApiOkResponse({ type: ProgressDTO, description: "Nodes, throughput and SimSet convergence progress" })
    index(): Promise<ProgressDTO> {
        return this.progressService.get();
    }

    // endpoint that returns the estimated progress of one SimSet's current step (its page polls it while it runs)
    @Get("sim-set/:id")
    @ApiParam({ name: "id", type: Number, example: 1 })
    @ApiOkResponse({ type: StepProgressDTO, description: "Step progress, or null before the first step exists" })
    simSet(@Param("id", ParseIntPipe) id: number): Promise<StepProgressDTO | null> {
        return this.progressService.simSetStep(id);
    }
}
