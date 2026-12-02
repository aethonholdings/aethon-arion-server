import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

/** A SimSet that evaluated a design point, with the optimiser steps (states) that used it. */
export class DesignPointSimSetDTO {
    @ApiProperty() id: number;
    @ApiProperty() description: string;
    @ApiProperty({ description: "Optimiser steps that used the design point: step count and optimiser state id" })
    steps: { stepCount: number; optimiserStateId: number }[];
}

/**
 * A design point: one set of configurator parameters run under one set of simulation parameters (a convergence
 * test), with its org configs' outcomes as shares of the most performance an org config could reach (the model's
 * performance ceiling), so that orgs of different sizes compare.
 */
export class DesignPointDTO {
    @ApiProperty() id: number;
    @ApiProperty() state: string;
    @ApiProperty() converged: boolean;
    @ApiProperty() modelName: string;
    @ApiProperty() configuratorName: string;
    @ApiProperty() hash: string;
    @ApiProperty({ description: "The configurator parameter data" }) configuratorParams: any;
    @ApiProperty() simConfigParams: { id: number; days: number; randomStreamType: string };
    @ApiProperty() agentCount: number;
    @ApiProperty({ description: "Org configs with a performance so far" }) orgConfigs: number;
    @ApiProperty({ description: "Runs counted towards convergence, all org configs" }) runs: number;
    @ApiPropertyOptional({ nullable: true, description: "Mean of the org configs' average performance" }) meanPerformance: number | null;
    @ApiPropertyOptional({ nullable: true, description: "Standard deviation between org configs" }) sdPerformance: number | null;
    @ApiPropertyOptional({ nullable: true, description: "Most performance an org config could reach (null when the model gives none)" }) ceiling: number | null;
    @ApiPropertyOptional({ nullable: true, description: "meanPerformance / ceiling" }) meanShare: number | null;
    @ApiPropertyOptional({ nullable: true, description: "sdPerformance / ceiling" }) sdShare: number | null;
    @ApiPropertyOptional({ nullable: true, description: "Share of org configs below failingBelow of the ceiling" }) failingShare: number | null;
    @ApiPropertyOptional({ nullable: true, description: "Share of org configs above workingAbove of the ceiling" }) workingShare: number | null;
    @ApiProperty({ type: DesignPointSimSetDTO, isArray: true }) simSets: DesignPointSimSetDTO[];
}

export class DesignPointIndexDTO {
    @ApiProperty({ description: "An org config below this share of the ceiling counts as failing" }) failingBelow: number;
    @ApiProperty({ description: "An org config above this share of the ceiling counts as working" }) workingAbove: number;
    @ApiProperty({ type: DesignPointDTO, isArray: true }) designPoints: DesignPointDTO[];
}

/** One org config of a design point. */
export class DesignPointOrgConfigDTO {
    @ApiProperty() orgConfigId: number;
    @ApiProperty() simConfigId: number;
    @ApiPropertyOptional({ nullable: true }) replicate: number | null;
    @ApiProperty() runCount: number;
    @ApiPropertyOptional({ nullable: true }) avgPerformance: number | null;
    @ApiPropertyOptional({ nullable: true }) stdDevPerformance: number | null;
    @ApiPropertyOptional({ nullable: true, description: "avgPerformance / ceiling" }) share: number | null;
    @ApiProperty() state: string;
    @ApiProperty() converged: boolean;
}

export class DesignPointViewDTO extends DesignPointDTO {
    @ApiProperty() failingBelow: number;
    @ApiProperty() workingAbove: number;
    @ApiProperty({ type: DesignPointOrgConfigDTO, isArray: true, description: "By average performance, best first" }) orgConfigList: DesignPointOrgConfigDTO[];
}
