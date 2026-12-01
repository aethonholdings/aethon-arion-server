# shellcheck shell=bash
# Shared by node-setup.sh (sourced): brings the node's repositories to the deployed branch.
#
# arion_sync_repos ROOT BRANCH REPO...  clones each missing repository, fetches the others and resets them to the
#                                       branch head; prints "changed" when any repository was cloned or moved, else
#                                       "unchanged" (a prebuilt image whose code is current needs no build).
# ARION_GIT_BASE overrides https://github.com/aethonholdings (tests).
arion_sync_repos() {
    local root="$1" branch="$2"; shift 2
    local base="${ARION_GIT_BASE:-https://github.com/aethonholdings}"
    local changed=0 r d before after
    for r in "$@"; do
        d="$root/aethon-arion-$r"
        if [ -d "$d/.git" ]; then
            before="$(git -C "$d" rev-parse HEAD)"
            git -C "$d" fetch -q --depth 1 origin "$branch"
            after="$(git -C "$d" rev-parse FETCH_HEAD)"
            if [ "$before" != "$after" ]; then
                git -C "$d" reset -q --hard FETCH_HEAD
                changed=1
            fi
        else
            git clone -q --depth 1 --branch "$branch" "$base/aethon-arion-$r.git" "$d"
            changed=1
        fi
    done
    [ "$changed" = 1 ] && echo changed || echo unchanged
}

# arion_commits ROOT REPO...  "core=<sha> pipeline=<sha> ..." for the image record
arion_commits() {
    local root="$1"; shift
    local r out=""
    for r in "$@"; do out="$out $r=$(git -C "$root/aethon-arion-$r" rev-parse --short HEAD)"; done
    echo "${out# }"
}
