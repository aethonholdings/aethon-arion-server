import { Controller, Get, Param, ParseIntPipe, Query } from "@nestjs/common";
import { ApiOkResponse, ApiParam, ApiQuery, ApiTags } from "@nestjs/swagger";
import { DesignPointService } from "./design-point.service";
import { DesignPointIndexDTO, DesignPointViewDTO } from "./design-point.dto";

@Controller("design-point")
@ApiTags("DesignPoint")
export class DesignPointController {
    constructor(private readonly designPointService: DesignPointService) {}

    // endpoint that lists every design point with its outcomes as shares of the performance ceiling
    @Get()
    @ApiQuery({ name: "model", required: false, type: String, example: "C1", description: "Only design points of this model" })
    @ApiOkResponse({ type: DesignPointIndexDTO, description: "Design points with their parameters and outcomes" })
    index(@Query("model") model?: string): Promise<DesignPointIndexDTO> {
        return this.designPointService.index(model || undefined);
    }

    // endpoint that returns one design point with its org configs
    @Get(":id")
    @ApiParam({ name: "id", type: Number, example: 78 })
    @ApiOkResponse({ type: DesignPointViewDTO, description: "The design point, its outcomes and its org configs" })
    view(@Param("id", ParseIntPipe) id: number): Promise<DesignPointViewDTO> {
        return this.designPointService.view(id);
    }
}
