import { BadRequestException, NotFoundException } from "@nestjs/common";
import { DescribeAutoScalingGroupsCommand, DescribeScalingActivitiesCommand, UpdateAutoScalingGroupCommand } from "@aws-sdk/client-auto-scaling";
import { DescribeInstancesCommand } from "@aws-sdk/client-ec2";
import { FleetService, NODE_READY_TAG } from "../../endpoints/fleet/fleet.service";

/** A fake AWS holding one Auto Scaling group and its instances. */
function fakeAws(group: { desired: number; min: number; max: number; instances?: any[]; ready?: string[]; failure?: string; ignoreUpdates?: boolean }) {
    const updates: any[] = [];
    const autoScaling = {
        send: async (command: any) => {
            if (command instanceof DescribeAutoScalingGroupsCommand) {
                return {
                    AutoScalingGroups: command.input.AutoScalingGroupNames?.[0] === "arion-nodes"
                        ? [{ DesiredCapacity: group.desired, MinSize: group.min, MaxSize: group.max, Instances: group.instances ?? [] }]
                        : []
                };
            }
            if (command instanceof UpdateAutoScalingGroupCommand) {
                updates.push(command.input);
                if (!group.ignoreUpdates) {
                    group.desired = command.input.DesiredCapacity as number;
                    group.min = command.input.MinSize as number;
                }
                return {};
            }
            if (command instanceof DescribeScalingActivitiesCommand) {
                return { Activities: group.failure ? [{ StatusCode: "Failed", StartTime: new Date(), StatusMessage: group.failure }] : [] };
            }
            throw new Error("unexpected command");
        }
    };
    const ec2 = {
        send: async (command: any) => {
            if (!(command instanceof DescribeInstancesCommand)) throw new Error("unexpected command");
            return {
                Reservations: [{
                    Instances: (command.input.InstanceIds ?? []).map((id: string) => ({
                        InstanceId: id,
                        LaunchTime: new Date("2026-11-28T10:00:00Z"),
                        Tags: (group.ready ?? []).includes(id) ? [{ Key: NODE_READY_TAG, Value: "true" }] : []
                    }))
                }]
            };
        }
    };
    return { autoScaling, ec2, updates, group };
}
/**
 * A fake database answering the idle check's two counts (active SimSets, runs in flight) and the no-results check
 * (seconds since the last result, processes simulating).
 */
function fakeDb(counts: { simSets: number; runs: number; lastResultAge?: number | null; simulating?: number } = { simSets: 0, runs: 0 }): any {
    return {
        query: async (sql: string) => {
            if (sql.includes("MAX(completedAt)")) return [{ age: counts.lastResultAge ?? null }];
            if (sql.includes("node_process")) return [{ n: counts.simulating ?? 0 }];
            return [{ n: sql.includes("sim_set") ? counts.simSets : counts.runs }];
        }
    };
}
const member = (id: string, state: string) => ({ InstanceId: id, InstanceType: "c7g.xlarge", LifecycleState: state, AvailabilityZone: "eu-west-2a" });

describe("FleetService", () => {
    it("is disabled when the server manages no fleet", async () => {
        const service = new FleetService(fakeDb()); // the test environment configures no fleet
        expect(await service.get()).toEqual({ enabled: false });
        await expect(service.scale(2)).rejects.toBeInstanceOf(NotFoundException);
    });

    it("reports each instance's phase and the counts, including those still to start", async () => {
        const aws = fakeAws({
            desired: 5, min: 0, max: 8, ready: ["i-run"],
            instances: [member("i-launch", "Pending"), member("i-build", "InService"), member("i-run", "InService"), member("i-stop", "Terminating:Wait")]
        });
        const service = new FleetService(fakeDb());
        service.setClients(aws.autoScaling, aws.ec2, "arion-nodes");
        const fleet = await service.get();
        expect(fleet.instances!.map((i) => [i.id, i.phase])).toEqual([["i-launch", "launching"], ["i-build", "building"], ["i-run", "running"], ["i-stop", "stopping"]]);
        expect(fleet.counts).toEqual({ launching: 1, building: 1, running: 1, stopping: 1, pending: 4 });
        expect(fleet.instances![0].launchTime).toBe("2026-11-28T10:00:00.000Z");
        expect(fleet.lastError).toBeNull();
    });

    it("reports why instances do not start", async () => {
        const aws = fakeAws({ desired: 2, min: 0, max: 8, failure: "There is no Spot capacity available that matches your request." });
        const service = new FleetService(fakeDb());
        service.setClients(aws.autoScaling, aws.ec2, "arion-nodes");
        expect((await service.get()).lastError).toContain("no Spot capacity");
    });

    it("scales within the group's maximum and lowers the minimum with the size", async () => {
        const aws = fakeAws({ desired: 2, min: 2, max: 8 });
        const service = new FleetService(fakeDb());
        service.setClients(aws.autoScaling, aws.ec2, "arion-nodes");
        expect((await service.scale(4)).desired).toBe(4);
        expect(aws.group).toEqual(expect.objectContaining({ desired: 4, min: 2 }));
        expect((await service.scale(0)).desired).toBe(0);
        expect(aws.group).toEqual(expect.objectContaining({ desired: 0, min: 0 })); // 0 stops every instance
        await expect(service.scale(9)).rejects.toBeInstanceOf(BadRequestException);
        await expect(service.scale(-1)).rejects.toBeInstanceOf(BadRequestException);
        await expect(service.scale(1.5)).rejects.toBeInstanceOf(BadRequestException);
        expect(aws.updates.length).toBe(2); // refused changes send nothing
    });

    it("reports a change that did not take effect instead of claiming success", async () => {
        const aws = fakeAws({ desired: 0, min: 0, max: 8, ignoreUpdates: true });
        const service = new FleetService(fakeDb());
        service.setClients(aws.autoScaling, aws.ec2, "arion-nodes");
        await expect(service.scale(3)).rejects.toThrow(/was not changed/);
    });

    it("reports a group that does not exist", async () => {
        const aws = fakeAws({ desired: 0, min: 0, max: 8 });
        const service = new FleetService(fakeDb());
        service.setClients(aws.autoScaling, aws.ec2, "missing");
        await expect(service.get()).rejects.toBeInstanceOf(NotFoundException);
    });

    it("stops the fleet after the idle time with no work and no runs in flight, and restarts the countdown on work", async () => {
        const counts = { simSets: 0, runs: 0 };
        const service = new FleetService(fakeDb(counts));
        const aws = fakeAws({ desired: 3, min: 0, max: 8 });
        service.setClients(aws.autoScaling, aws.ec2, "arion-nodes");
        service.setIdleStopMinutes(15);
        const t0 = new Date("2026-11-28T12:00:00Z");
        const at = (minutes: number) => new Date(t0.getTime() + minutes * 60000);
        expect(await service.checkIdle(t0)).toBe(false); // idle from now
        expect((await service.get()).autoStop).toEqual({
            idleStopMinutes: 15,
            idleSince: t0.toISOString(),
            stopsAt: at(15).toISOString(),
            lastStoppedAt: null,
            lastStopReason: null,
            noResultStopMinutes: 20,
            lastResultAt: null,
            noResultStopsAt: null // no instance
        });
        // work appears: the countdown is reset
        counts.runs = 2;
        expect(await service.checkIdle(at(10))).toBe(false);
        expect((await service.get()).autoStop?.idleSince).toBeNull();
        counts.runs = 0;
        expect(await service.checkIdle(at(11))).toBe(false);
        expect(await service.checkIdle(at(25))).toBe(false); // 14 minutes idle
        expect(await service.checkIdle(at(26))).toBe(true); // 15 minutes: stopped
        expect(aws.group.desired).toBe(0);
        expect((await service.get()).autoStop?.lastStoppedAt).toBe(at(26).toISOString());
        // already at 0: nothing more to do
        expect(await service.checkIdle(at(60))).toBe(false);
        expect(aws.updates.length).toBe(1);
        // a running SimSet is work, even with no run in flight
        aws.group.desired = 2;
        counts.simSets = 1;
        expect(await service.checkIdle(at(200))).toBe(false);
        expect(aws.group.desired).toBe(2);
        // off when idleStopMinutes is 0
        counts.simSets = 0;
        service.setIdleStopMinutes(0);
        expect(await service.checkIdle(at(300))).toBe(false);
        expect(await service.checkIdle(at(400))).toBe(false);
        expect((await service.get()).autoStop?.idleStopMinutes).toBe(0);
    });

    it("stops a running fleet that has had no results for the delay while no process simulates, after a launch grace", async () => {
        // the instances launched at 10:00 (fake EC2); a SimSet is running, so the idle stop does not apply
        const counts = { simSets: 1, runs: 5, lastResultAge: null as number | null, simulating: 0 };
        const service = new FleetService(fakeDb(counts));
        const aws = fakeAws({ desired: 2, min: 0, max: 8, instances: [member("i-1", "InService"), member("i-2", "InService")] });
        service.setClients(aws.autoScaling, aws.ec2, "arion-nodes");
        service.setNoResultStopMinutes(20);
        const launched = new Date("2026-11-28T10:00:00Z");
        const at = (minutes: number) => new Date(launched.getTime() + minutes * 60000);
        // within the launch grace: never stopped, whatever the results
        expect(await service.checkIdle(at(19))).toBe(false);
        expect((await service.get()).autoStop?.noResultStopsAt).toBe(at(20).toISOString());
        // a result 5 minutes ago: working
        counts.lastResultAge = 300;
        expect(await service.checkIdle(at(40))).toBe(false);
        expect((await service.get()).autoStop).toEqual(
            expect.objectContaining({ lastResultAt: at(35).toISOString(), noResultStopsAt: at(55).toISOString(), noResultStopMinutes: 20 })
        );
        // 25 minutes without results but a process simulating (a long run): kept
        counts.lastResultAge = 1500;
        counts.simulating = 1;
        expect(await service.checkIdle(at(60))).toBe(false);
        expect((await service.get()).autoStop?.noResultStopsAt).toBeNull();
        expect(aws.group.desired).toBe(2);
        // nothing simulating: stopped
        counts.simulating = 0;
        expect(await service.checkIdle(at(61))).toBe(true);
        expect(aws.group.desired).toBe(0);
        expect((await service.get()).autoStop).toEqual(expect.objectContaining({ lastStoppedAt: at(61).toISOString(), lastStopReason: "no-results" }));
        // at 0: nothing more to do
        expect(await service.checkIdle(at(90))).toBe(false);
        expect(aws.updates.length).toBe(1);
        // off when noResultStopMinutes is 0
        aws.group.desired = 2;
        service.setNoResultStopMinutes(0);
        expect(await service.checkIdle(at(200))).toBe(false);
        expect(aws.group.desired).toBe(2);
    });
});
