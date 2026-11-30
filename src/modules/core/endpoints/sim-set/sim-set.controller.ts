import { Body, Controller, Delete, Get, Param, Post, Query, ParseIntPipe, ValidationPipe } from "@nestjs/common";
import { SimSetService } from "./sim-set.service";
import { SimSetSummaryService, SimSetVersion } from "./sim-set-summary.service";
import { ApiBody, ApiOkResponse, ApiParam, ApiTags } from "@nestjs/swagger";
import { SimSetDTOCreate, SimSetDTOGet, SimSetQueryDTO } from "../../../../common/dto/sim-set.dto";

@Controller("sim-set")
@ApiTags("SimSet")
export class SimSetController {
    constructor(
        private simSetService: SimSetService,
        private readonly summaryService: SimSetSummaryService
    ) {}

    // endpoint that fetches an index of all SimSets
    @Get()
    @ApiOkResponse({
        type: SimSetDTOGet,
        isArray: true,
        description: "An array of all simulation sets, subject to a query filter"
    })
    index(
        @Query(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
        query: SimSetQueryDTO
    ): Promise<SimSetDTOGet[]> {
        return this.simSetService.findAll(query) as Promise<SimSetDTOGet[]>;
    }

    // endpoint that fetches the details of a single SimSet based on ID
    @Get(":id")
    @ApiParam({ name: "id", type: Number, description: "The unique identifier of the simulation set", example: 1 })
    @ApiOkResponse({ type: SimSetDTOCreate, description: "The details of the simulation set" })
    view(@Param("id", ParseIntPipe) id: number): Promise<SimSetDTOCreate> {
        return this.simSetService.findOne(id) as Promise<SimSetDTOCreate>;
    }

    // endpoint that returns a SimSet's steps, design points and sim configs without the org configs' agent tensors
    // (the analyst's SimSet page); cached until the SimSet changes
    @Get(":id/summary")
    @ApiParam({ name: "id", type: Number, description: "The unique identifier of the simulation set", example: 1 })
    @ApiOkResponse({ description: "The SimSet in the shape of GET /sim-set/:id, org configs reduced to id, replicate and agent count, plus its version" })
    summary(@Param("id", ParseIntPipe) id: number): Promise<any> {
        return this.summaryService.summary(id);
    }

    // endpoint that returns a stamp that changes whenever the SimSet's data changes, for cheap polling
    @Get(":id/version")
    @ApiParam({ name: "id", type: Number, description: "The unique identifier of the simulation set", example: 1 })
    @ApiOkResponse({ description: "{ id, state, version }" })
    version(@Param("id", ParseIntPipe) id: number): Promise<SimSetVersion> {
        return this.summaryService.version(id);
    }

    // endpoint that generates a new SimSet
    @Post()
    @ApiBody({
        type: SimSetDTOCreate,
        examples: { example1: { value: { description: "Simulation set for testing the new model", type: "C1" } } }
    })
    @ApiOkResponse({ type: SimSetDTOGet, description: "The newly created simulation set" })
    create(@Body() simSet: SimSetDTOCreate): Promise<SimSetDTOGet> {
        return this.simSetService.create(simSet) as Promise<SimSetDTOGet>;
    }

    // endpoint that deletes a SimSet
    @Delete(":id")
    @ApiParam({
        name: "id",
        type: Number,
        description: "The unique identifier of the simulation set to be deleted",
        example: 1
    })
    @ApiOkResponse({ type: Number, description: "The ID of the simulation set deleted" })
    delete(@Param("id", ParseIntPipe) id: number): Promise<number> {
        return this.simSetService.delete(id);
    }
}
