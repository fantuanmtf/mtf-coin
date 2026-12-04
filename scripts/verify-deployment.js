import { verifyDeployment } from '../src/verify-deployment.js';

const statePath = process.argv[2];

if (!statePath) {
  console.error('Usage: npm run verify -- <path-to-deployment-state.json>');
  console.error('Example: npm run verify -- deployments/devnet-20261204-120000-abc123.json');
  process.exit(1);
}

try {
  const { summary } = await verifyDeployment({ statePath });
  console.log('\n=== deployment verified ===');
  console.log(JSON.stringify(summary, null, 2));
  console.log('=== end verification ===\n');
} catch (error) {
  console.error(`VERIFY FAILED: ${error.message}`);
  process.exitCode = 1;
}
