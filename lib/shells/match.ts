import { createContext, Script } from "node:vm";

/** The 500-character cap alone does NOT bound regexp backtracking. Run a whole pipe chunk under a CPU deadline. */
export function compileMatch(pattern: string): (lines: string[]) => string[] {
	const scope = createContext({ pattern, lines: [] });
	try {
		new Script("const regex = new RegExp(pattern)").runInContext(scope, { timeout: 50 });
	} catch {
		throw new Error("Invalid match regular expression or compilation time limit exceeded");
	}
	const filter = new Script("lines.filter(line => regex.test(line))");
	return (lines) => {
		scope.lines = lines;
		try {
			return filter.runInContext(scope, { timeout: 50 });
		} finally {
			scope.lines = [];
		}
	};
}
