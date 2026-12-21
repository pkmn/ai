// CLI wrapper around `tournament.unpackOciRootfs` used by `arena/scripts/bake-image.sh` so GCP
// tournament image baking shares the exact same OCI allowlist, manifest/layer validation, registry
// auth, entrypoint synthesis, apparent-size cap, and symlink-safe mountpoint checks as Node.

import * as fs from 'fs';
import {parseArgs} from 'util';

import * as tournament from './tournament';

function main(): void {
  const {values} = parseArgs({
    args: process.argv.slice(2),
    options: {
      'agent-id': {type: 'string'},
      image: {type: 'string'},
      sha256: {type: 'string'},
      'auth-token-file': {type: 'string'},
      'layout-out': {type: 'string'},
      'root-dir': {type: 'string'},
    },
    allowPositionals: false,
  });

  const agentId = values['agent-id']?.trim();
  const image = values.image?.trim();
  if (!agentId || !image) {
    console.error(
      'Usage: node build/arena/bake.js --agent-id <id> --image <url> ' +
      '[--sha256 <hex>] [--auth-token-file <path>] [--layout-out <dir>] [--root-dir <dir>]'
    );
    process.exit(2);
  }

  const authToken = values['auth-token-file']
    ? fs.readFileSync(values['auth-token-file'], 'utf8').trim() || undefined
    : undefined;

  const result = tournament.unpackOciRootfs({
    targetId: agentId,
    imageRef: image,
    expectedSha256: values.sha256?.trim() || undefined,
    authToken,
    keepLayoutDir: values['layout-out']?.trim() || undefined,
    rootDir: values['root-dir']?.trim() || undefined,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
