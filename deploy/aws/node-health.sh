#!/usr/bin/env bash
# Instance health for an Arion node (node plan step 2.6), run by cron every 5 minutes as root.
# A node process that fails its self-check exits for pm2 to restart it. When this instance's processes keep
# restarting (or pm2 gave up on them), the instance is marked unhealthy and the Auto Scaling group replaces it.
# Environment (from /etc/arion/node-health.env): ARION_REGION, INSTANCE_ID
set -uo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin:/snap/bin:$PATH"
. /etc/arion/node-health.env
STATE=/var/lib/arion/node-health.state
WINDOW_S=1800          # look-back window for restarts
mkdir -p "$(dirname "$STATE")"

# pm2's view of the node processes: restarts in total, processes errored or stopped, processes in all
read -r RESTARTS DOWN TOTAL < <(sudo -u arion -H pm2 jlist 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
        let apps = []; try { apps = JSON.parse(s).filter((a) => a.name === "arion-node"); } catch {}
        const restarts = apps.reduce((n, a) => n + (a.pm2_env?.restart_time ?? 0), 0);
        // a process pm2 gave up on (crash loop) or that was stopped; a restart in progress is not counted
        const down = apps.filter((a) => ["errored", "stopped"].includes(a.pm2_env?.status)).length;
        console.log(restarts, down, apps.length);
    });')
[ -n "${TOTAL:-}" ] && [ "$TOTAL" -gt 0 ] || { echo "$(date -Is) no node processes under pm2"; exit 0; }

# restarts within the window: keep (time restarts) samples, drop those older than the window
NOW=$(date +%s)
echo "$NOW $RESTARTS" >> "$STATE"
awk -v cut=$((NOW - WINDOW_S)) '$1 >= cut' "$STATE" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
OLDEST=$(head -n1 "$STATE" | awk '{print $2}')
RECENT=$((RESTARTS - OLDEST))
[ "$RECENT" -lt 0 ] && RECENT=0   # pm2 was reset

# unhealthy: at least half the processes are down, or more than 3 restarts per process in the window
if [ $((DOWN * 2)) -ge "$TOTAL" ] || [ "$RECENT" -gt $((TOTAL * 3)) ]; then
    echo "$(date -Is) unhealthy: $DOWN of $TOTAL processes down, $RECENT restarts in ${WINDOW_S}s; asking for a replacement"
    aws autoscaling set-instance-health --region "$ARION_REGION" --instance-id "$INSTANCE_ID" --health-status Unhealthy
fi
