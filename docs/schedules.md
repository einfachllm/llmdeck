# Schedules and time zone

A schedule repeats (weekdays + time, or a cron expression like `0 22 * * 1-5`) or runs once.
Actions: start, stop, restart, switch to a model, stop all models, stop all and free memory.

**All schedule times are in the hub's time zone**, not your browser's. The Schedules tab shows which
one it is, e.g. `CET (UTC+01:00)`. With `install.sh` / `install-macos.sh` that is the machine's system
time zone; the Docker Compose file mounts the host's `/etc/localtime` for the same result (without it, a
container runs in UTC). For DST-correct schedules the zone must also be resolvable by name: on hosts
where `/etc/localtime` is not a symlink, set `TZ` in the Compose file (see its comments) or uncomment
the `/etc/timezone` mount (Debian/Ubuntu). Change the zone with `sudo timedatectl set-timezone Europe/Berlin`
on Linux, then restart the manager.

If the hub was off when a repeating schedule was due, that run is skipped; a missed one-time schedule
still runs if it is less than 10 minutes late.

DST transitions are handled: when the clock goes back, a repeated time (e.g. 02:30 twice) fires once
for daily or weekly schedules - an hourly schedule keeps its rhythm and runs in both occurrences. When
the clock springs forward, a schedule at a non-existent time (02:30) runs at the transition (03:00).
The hub resolves its zone by name from `TZ`, the `/etc/localtime` symlink or `/etc/timezone`; if none
resolves it falls back to a fixed offset, which is correct for UTC but cannot see transitions.
