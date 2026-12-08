import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { bindIdleCompact } from "../lib/idle-compact/bind.ts";
import { clock } from "../lib/idle-compact/idle-compactor.ts";
import { CONFIG_FILE } from "../lib/idle-compact/settings.ts";

export default function idleCompact(pi: ExtensionAPI) {
	bindIdleCompact(pi, process.env.PI_IDLE_COMPACT_CONFIG || join(getAgentDir(), CONFIG_FILE), clock, process.env.PI_SUBAGENT_CHILD === "1");
}
