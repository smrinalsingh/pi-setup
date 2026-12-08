// Loaded ONLY from the throwaway agent directory, not via daemon argv.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export default function (pi: any) {
	const record = (msg: string) => appendFileSync(join(process.env.PI_CODING_AGENT_DIR!, 'probe'), msg+'\n');
	pi.on('session_start', () => {
		if (process.env.PI_MANAGED_INSTALL_ROOT) throw Error('real managed install root reached the test session');
		record(`started ${process.pid}`);
		record(`argv ${JSON.stringify(process.argv.slice(2))}`);
	});
	pi.registerCommand('hosted-dialogs', { description:'Exercise all RPC dialogs', handler:async (_: string, c: any) => {
		const results = [await c.ui.confirm('confirm?','test'),await c.ui.select('select?',['no']),await c.ui.input('input?'),await c.ui.editor('editor?','')];
		record(results[0] === false && results.slice(1).every(x => x === undefined) ? 'all cancelled' : 'unexpected answer');
	} });
	pi.registerCommand('hosted-exit', { description:'Exercise a spontaneous clean exit', handler:async (_:string,c:any) => { c.shutdown(); } });
}
