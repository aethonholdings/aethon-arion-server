import { Body, Controller, Get, HttpCode, Post, Req } from "@nestjs/common";
import { ApiBody, ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { NodeAuth } from "../../../auth/node-auth.decorator";
import { NodeService } from "./node.service";
import { HeartbeatDTO, HeartbeatReplyDTO, NodeCommandCreateDTO, NodeCommandDTO } from "./node.dto";
import { NodeCommandService } from "./node-command.service";

@Controller("node")
@ApiTags("Node")
export class NodeController {
    constructor(
        private readonly nodeService: NodeService,
        private readonly commandService: NodeCommandService
    ) {}

    // endpoint through which a node process reports what it is doing (every 10 s)
    @Post("heartbeat")
    @HttpCode(200)
    @NodeAuth()
    @ApiBody({ type: HeartbeatDTO })
    @ApiOkResponse({ type: HeartbeatReplyDTO, description: "Commands for the process, and the node code version expected" })
    heartbeat(@Body() body: HeartbeatDTO, @Req() request: any): Promise<HeartbeatReplyDTO> {
        return this.nodeService.heartbeat(body, request?.authorisedNode?.id);
    }

    // endpoint that queues a command for node processes (pause, resume, drain, restart, set-processes), delivered
    // in their heartbeat replies
    @Post("command")
    @HttpCode(200)
    @ApiBody({ type: NodeCommandCreateDTO })
    @ApiOkResponse({ type: NodeCommandDTO, description: "The queued command" })
    command(@Body() body: NodeCommandCreateDTO): Promise<NodeCommandDTO> {
        return this.commandService.create(body);
    }

    // endpoint that lists the last day's commands with how many processes received and acknowledged them
    @Get("command")
    @ApiOkResponse({ type: NodeCommandDTO, isArray: true })
    commands(): Promise<NodeCommandDTO[]> {
        return this.commandService.list();
    }
}
