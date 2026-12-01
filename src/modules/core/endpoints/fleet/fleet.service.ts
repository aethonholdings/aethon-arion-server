import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { DataSource } from "typeorm";
import {
    AutoScalingClient,
    DescribeAutoScalingGroupsCommand,
    DescribeScalingActivitiesCommand,
    UpdateAutoScalingGroupCommand
} from "@aws-sdk/client-auto-scaling";
import { DescribeInstancesCommand, EC2Client } from "@aws-sdk/client-ec2";
import environment from "../../../../../env/environment";
import { FleetAutoStopDTO, FleetCountsDTO, FleetDTO, FleetInstanceDTO, FleetInstancePhase } from "./fleet.dto";

type Client = { send: (command: any) => Promise<any> };

/** Tag a node instance sets on itself once its node processes run (deploy/aws/node-setup.sh). */
export const NODE_READY_TAG = "arion:node-ready";

/** How often the idle auto-stop checks for work. */
export const IDLE_CHECK_MS = 60000;

/**
 * The node fleet: an AWS Auto Scaling group whose size the analyst can set (env `fleet`). It is stopped when it has had
 * nothing to do for `fleet.idleStopMinutes` (node plan step 3.2), and when it is running but no result has arrived for
 * `fleet.noResultStopMinutes` while no node process is simulating (broken or stuck nodes).
 */
@Injectable()
export class FleetService implements OnModuleInit, OnModuleDestroy {
    private _logger: Logger = new Logger(FleetService.name);
    private _group: string | null;
    private _autoScaling: Client | null;
    private _ec2: Client | null;
    private _idleStopMinutes: number;
    private _noResultStopMinutes: number;
    /** From the last check: when the last result arrived, and whether any process was simulating. */
    private _lastResultAt: Date | null = null;
    private _simulating: boolean = false;
    private _lastStopReason: "idle" | "no-results" | null = null;
    private _idleSince: Date | null = null;
    private _lastStoppedAt: Date | null = null;
    private _timer: NodeJS.Timeout | null = null;

    constructor(private dataSource: DataSource) {
        const fleet = environment().fleet;
        this._idleStopMinutes = fleet?.idleStopMinutes ?? 15;
        this._noResultStopMinutes = fleet?.noResultStopMinutes ?? 20;
        this._group = fleet?.autoScalingGroup ?? null;
        // credentials come from the instance role (no keys are stored)
        this._autoScaling = this._group ? new AutoScalingClient({ region: fleet?.region }) : null;
        this._ec2 = this._group ? new EC2Client({ region: fleet?.region }) : null;
    }

    onModuleInit(): void {
        if (!this._group || (this._idleStopMinutes <= 0 && this._noResultStopMinutes <= 0)) return;
        this._timer = setInterval(() => void this.checkIdle().catch((error) => this._logger.warn(`Idle check failed: ${error?.message ?? error}`)), IDLE_CHECK_MS);
        this._timer.unref?.();
    }

    onModuleDestroy(): void {
        if (this._timer) clearInterval(this._timer);
    }

    /** Sets the auto-stop delay (tests). */
    setIdleStopMinutes(minutes: number): void {
        this._idleStopMinutes = minutes;
    }

    /** Sets the no-results auto-stop delay (tests). */
    setNoResultStopMinutes(minutes: number): void {
        this._noResultStopMinutes = minutes;
    }

    /**
     * True when there is nothing for the fleet to do: no SimSet that is not completed or failed, and no run handed out
     * whose lease has not expired.
     */
    async idle(): Promise<boolean> {
        const [[simSets], [runs]] = await Promise.all([
            this.dataSource.query(`SELECT COUNT(*) AS n FROM sim_set WHERE state NOT IN ('completed', 'failed')`),
            this.dataSource.query(`SELECT COUNT(*) AS n FROM run WHERE resultId IS NULL AND failedAt IS NULL AND leaseExpiresAt > NOW()`)
        ]);
        return Number(simSets?.n ?? 0) === 0 && Number(runs?.n ?? 0) === 0;
    }

    /**
     * The idle auto-stop check (every minute): records since when the fleet has had no work, and scales it to 0 once
     * that has lasted `idleStopMinutes`. Returns true when it stopped the fleet.
     */
    async checkIdle(now: Date = new Date()): Promise<boolean> {
        if (!this._group) return false;
        if (await this.checkNoResults(now)) return true;
        if (this._idleStopMinutes <= 0) return false;
        if (!(await this.idle())) {
            this._idleSince = null;
            return false;
        }
        if (!this._idleSince) this._idleSince = now;
        if (now.getTime() - this._idleSince.getTime() < this._idleStopMinutes * 60000) return false;
        const fleet = await this.get();
        if (!fleet.enabled || (fleet.desired ?? 0) === 0) return false;
        this._logger.log(`No work for ${this._idleStopMinutes} minutes: stopping the fleet (${fleet.desired} instances)`);
        await this.scale(0);
        this._lastStoppedAt = now;
        this._lastStopReason = "idle";
        this._idleSince = null;
        return true;
    }

    /** Seconds since the last result (null when there is none) and whether a process is simulating now. */
    async activity(): Promise<{ lastResultAgeSeconds: number | null; simulating: boolean }> {
        const [[last], [simulating]] = await Promise.all([
            this.dataSource.query(`SELECT TIMESTAMPDIFF(SECOND, MAX(completedAt), NOW()) AS age FROM run`),
            this.dataSource.query(
                `SELECT COUNT(*) AS n FROM node_process WHERE state = 'simulating' AND lastHeartbeatAt > NOW() - INTERVAL 60 SECOND`
            )
        ]);
        const age = last?.age;
        return { lastResultAgeSeconds: age === null || age === undefined ? null : Number(age), simulating: Number(simulating?.n ?? 0) > 0 };
    }

    /**
     * The no-results auto-stop (part of the minute check): stops the fleet when it has instances, none of them launched
     * in the last `noResultStopMinutes` (time to build and start), no result has arrived for that long, and no process
     * is simulating (a long run in progress is not a stall). Returns true when it stopped the fleet.
     */
    async checkNoResults(now: Date = new Date()): Promise<boolean> {
        if (!this._group || this._noResultStopMinutes <= 0) return false;
        const { lastResultAgeSeconds, simulating } = await this.activity();
        this._lastResultAt = lastResultAgeSeconds === null ? null : new Date(now.getTime() - lastResultAgeSeconds * 1000);
        this._simulating = simulating;
        const limitMs = this._noResultStopMinutes * 60000;
        if (simulating || (lastResultAgeSeconds !== null && lastResultAgeSeconds * 1000 < limitMs)) return false;
        const fleet = await this.get();
        if (!fleet.enabled || (fleet.desired ?? 0) === 0) return false;
        const oldest = FleetService.oldestLaunch(fleet.instances ?? []);
        if (oldest === null || now.getTime() - oldest.getTime() < limitMs) return false;
        this._logger.warn(`No results for ${this._noResultStopMinutes} minutes and no process simulating: stopping the fleet (${fleet.desired} instances)`);
        await this.scale(0);
        this._lastStoppedAt = now;
        this._lastStopReason = "no-results";
        this._idleSince = null;
        return true;
    }

    /** Launch time of the longest-running instance that is not stopping, or null. */
    static oldestLaunch(instances: FleetInstanceDTO[]): Date | null {
        const times = instances.filter((i) => i.phase !== "stopping" && i.launchTime).map((i) => new Date(i.launchTime as string).getTime());
        return times.length > 0 ? new Date(Math.min(...times)) : null;
    }

    private _autoStop(instances: FleetInstanceDTO[], desired: number): FleetAutoStopDTO {
        const enabled = this._idleStopMinutes > 0;
        const noResults = this._noResultStopMinutes;
        // when the no-results stop would act: the later of the last result and the oldest launch, plus the delay
        let noResultStopsAt: string | null = null;
        const oldest = FleetService.oldestLaunch(instances);
        if (noResults > 0 && desired > 0 && !this._simulating && oldest) {
            const from = Math.max(oldest.getTime(), this._lastResultAt?.getTime() ?? 0);
            noResultStopsAt = new Date(from + noResults * 60000).toISOString();
        }
        return {
            idleStopMinutes: enabled ? this._idleStopMinutes : 0,
            idleSince: enabled && this._idleSince ? this._idleSince.toISOString() : null,
            stopsAt: enabled && this._idleSince ? new Date(this._idleSince.getTime() + this._idleStopMinutes * 60000).toISOString() : null,
            lastStoppedAt: this._lastStoppedAt ? this._lastStoppedAt.toISOString() : null,
            lastStopReason: this._lastStopReason,
            noResultStopMinutes: noResults > 0 ? noResults : 0,
            lastResultAt: this._lastResultAt ? this._lastResultAt.toISOString() : null,
            noResultStopsAt
        };
    }

    /** Replaces the AWS clients (tests). */
    setClients(autoScaling: Client, ec2: Client, group: string): void {
        this._autoScaling = autoScaling;
        this._ec2 = ec2;
        this._group = group;
    }

    async get(): Promise<FleetDTO> {
        if (!this._autoScaling || !this._group) return { enabled: false };
        const response = await this._autoScaling.send(new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [this._group] }));
        const group = response.AutoScalingGroups?.[0];
        if (!group) throw new NotFoundException(`Auto Scaling group ${this._group} not found`);
        const members: any[] = group.Instances ?? [];

        // launch times and readiness tags from EC2 (best effort: without them, in-service instances count as building)
        const details = new Map<string, any>();
        if (members.length > 0 && this._ec2) {
            try {
                const ec2 = await this._ec2.send(new DescribeInstancesCommand({ InstanceIds: members.map((m) => m.InstanceId) }));
                for (const reservation of ec2.Reservations ?? []) for (const instance of reservation.Instances ?? []) details.set(instance.InstanceId, instance);
            } catch (error) {
                this._logger.warn(`EC2 instance details unavailable: ${(error as Error)?.message ?? error}`);
            }
        }
        const instances: FleetInstanceDTO[] = members.map((member) => {
            const detail = details.get(member.InstanceId);
            const ready = (detail?.Tags ?? []).some((tag: any) => tag.Key === NODE_READY_TAG && tag.Value === "true");
            return {
                id: member.InstanceId,
                type: member.InstanceType,
                state: member.LifecycleState,
                phase: FleetService.phase(member.LifecycleState, ready),
                availabilityZone: member.AvailabilityZone,
                launchTime: detail?.LaunchTime ? new Date(detail.LaunchTime).toISOString() : undefined
            };
        });
        const count = (phase: FleetInstancePhase) => instances.filter((i) => i.phase === phase).length;
        const desired: number = group.DesiredCapacity ?? 0;
        const counts: FleetCountsDTO = {
            launching: count("launching"),
            building: count("building"),
            running: count("running"),
            stopping: count("stopping"),
            pending: Math.max(0, desired - count("running"))
        };
        return {
            enabled: true,
            group: this._group,
            desired,
            min: group.MinSize ?? 0,
            max: group.MaxSize ?? 0,
            counts,
            instances,
            lastError: counts.pending > 0 ? await this._lastLaunchError() : null,
            autoStop: this._autoStop(instances, desired)
        };
    }

    /** Sets the number of node instances, within the group's maximum. */
    async scale(desired: number): Promise<FleetDTO> {
        const current = await this.get();
        if (!current.enabled) throw new NotFoundException("This server does not manage a node fleet");
        if (!Number.isInteger(desired) || desired < 0 || desired > (current.max as number)) {
            throw new BadRequestException(`The fleet size must be a whole number from 0 to ${current.max}`);
        }
        // the minimum is lowered with the size, so that 0 always stops every instance
        await (this._autoScaling as Client).send(
            new UpdateAutoScalingGroupCommand({
                AutoScalingGroupName: this._group as string,
                DesiredCapacity: desired,
                MinSize: Math.min(current.min as number, desired)
            })
        );
        this._logger.log(`Fleet ${this._group} scaled from ${current.desired} to ${desired} instances`);
        const updated = await this.get();
        if (updated.desired !== desired) {
            throw new BadRequestException(`The fleet size was not changed (target ${updated.desired}, requested ${desired})`);
        }
        return updated;
    }

    /** Phase of an instance from its Auto Scaling lifecycle state and the node's readiness tag. */
    static phase(lifecycleState: string, ready: boolean): FleetInstancePhase {
        const state = String(lifecycleState ?? "");
        if (state.startsWith("Terminating") || state === "Terminated" || state.startsWith("Detach") || state.startsWith("Standby")) return "stopping";
        if (state.startsWith("Pending")) return "launching";
        return ready ? "running" : "building";
    }

    /** The most recent failed launch in the last hour (e.g. no Spot capacity), or null. */
    private async _lastLaunchError(): Promise<string | null> {
        try {
            const response = await (this._autoScaling as Client).send(
                new DescribeScalingActivitiesCommand({ AutoScalingGroupName: this._group as string, MaxRecords: 5 })
            );
            const failed = (response.Activities ?? []).find(
                (a: any) => a.StatusCode === "Failed" && Date.now() - new Date(a.StartTime).getTime() < 3600000
            );
            return failed ? `${failed.StatusMessage ?? failed.Description}`.slice(0, 300) : null;
        } catch {
            return null;
        }
    }
}
