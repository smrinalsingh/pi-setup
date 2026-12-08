// Every job the fixture (including the live proxy model) may start. Gates live in its private cwd.
export const commands = {
	retry: "exit 1",
	gate: "echo ready; while [ ! -e release ]; do sleep .04; done; echo finished",
	cursor: "echo first; while [ ! -e advance ]; do sleep .04; done; echo second; exec sleep 60",
	quiet: "sleep 60",
	group: "echo $$ $PPID; exec sleep 45",
	tree: "sleep 60 & echo $!; wait",
	stubborn: "trap '' TERM; echo stubborn; exec sleep 60",
	monitor:
		"echo skip; echo HIT-err >&2; for i in 1 2 3 4; do while [ ! -e line$i ]; do sleep .04; done; echo HIT-$i; done; while [ ! -e release ]; do sleep .04; done",
	tui: "cat sample.txt; exec sleep 60",
	live: "echo live-ready; exec sleep 30",
};
// Foreground `bash` commands the fixture model may run (moved to the background by Ctrl+B, /shells bg or the timeout).
export const foreground = {
	sleep: "sleep 30; echo done",
	gate: "echo before; while [ ! -e fg-release ]; do sleep .04; done; echo after",
};
