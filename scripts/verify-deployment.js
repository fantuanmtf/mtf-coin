import { verifyDeployment } from '../src/verify-deployment.js';

function printHelp() {
  console.log(`Usage: npm run verify -- <state.json> [options]
       npm run verify -- --state <state.json> [options]

Options:
  --allow-supply-increase       Accept an on-chain supply at or above the
                                deployment state supply (post-inflation verify)
  --expected-supply <uiAmount>  Require this exact total supply, in UI units
                                (must be at least the state supply)
  -h, --help                    Show this help

Examples:
  npm run verify -- deployments/devnet-20261204-120000-abc123.json
  npm run verify -- deployments/devnet-....json --allow-supply-increase
  npm run verify -- deployments/devnet-....json --expected-supply 1100000
`);
}

function parseArgs(argv) {
  const options = {
    statePath: null,
    allowSupplyIncrease: false,
    expectedSupply: null,
    help: false,
  };

  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--allow-supply-increase') {
      options.allowSupplyIncrease = true;
    } else if (arg === '--expected-supply') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--expected-supply requires a value');
      }
      options.expectedSupply = value;
      index += 1;
    } else if (arg === '--state') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--state requires a value');
      }
      if (options.statePath) {
        throw new Error('pass only one deployment state path');
      }
      options.statePath = value;
      index += 1;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown argument: ${arg}`);
    } else if (!options.statePath) {
      options.statePath = arg;
    } else {
      throw new Error(`unexpected extra argument: ${arg}`);
    }
  }

  if (options.allowSupplyIncrease && options.expectedSupply !== null) {
    throw new Error(
      '--allow-supply-increase and --expected-supply are mutually exclusive',
    );
  }
  return options;
}

let options;
try {
  options = parseArgs(process.argv);
} catch (error) {
  console.error(`VERIFY FAILED: ${error.message}`);
  process.exit(1);
}

if (options.help) {
  printHelp();
  process.exit(0);
}
if (!options.statePath) {
  printHelp();
  process.exit(1);
}

try {
  const { summary } = await verifyDeployment({
    statePath: options.statePath,
    allowSupplyIncrease: options.allowSupplyIncrease,
    expectedSupply: options.expectedSupply,
  });
  console.log('\n=== deployment verified ===');
  console.log(JSON.stringify(summary, null, 2));
  console.log('=== end verification ===\n');
} catch (error) {
  console.error(`VERIFY FAILED: ${error.message}`);
  process.exitCode = 1;
}
