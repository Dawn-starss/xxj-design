#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const EVIDENCE_NAME = 'stage0-production-evidence.json';
const SIDECAR_NAME = EVIDENCE_NAME + '.sha256';
const TEMP_NAME = EVIDENCE_NAME + '.tmp';

function usage() {
  return [
    'Usage: node scripts/stage0-production-evidence.mjs [--run-dir <dir>] [--verify]',
    '',
    'Rebuilds stage0-production-evidence.json from manifest/review/preflight and source assets.',
    'The evidence file and its sidecar are never included in their own files list.',
    '--verify checks the existing evidence and sidecar without writing.',
  ].join('\n');
}

function parseArgs(argv) {
  let runDir = path.resolve('.tmp-stage0-production-01');
  let verify = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      return { help: true, runDir, verify };
    }
    if (arg === '--verify') {
      verify = true;
      continue;
    }
    if (arg === '--run-dir') {
      const value = argv[index + 1];
      if (!value) throw new Error('--run-dir requires a value');
      runDir = path.resolve(value);
      index += 1;
      continue;
    }
    throw new Error('Unknown argument: ' + arg);
  }
  return { help: false, runDir, verify };
}

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function sha256File(filePath) {
  return sha256Bytes(await readFile(filePath));
}

async function walkFiles(rootDir) {
  const files = [];
  async function visit(currentDir) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolutePath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await visit(absolutePath);
      } else if (entry.isFile()) {
        files.push(absolutePath);
      }
    }
  }
  await visit(rootDir);
  return files;
}

function assertInside(rootDir, targetPath, label) {
  const relative = path.relative(rootDir, targetPath);
  if (relative === '' || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error(label + ' must stay inside the run directory: ' + targetPath);
  }
}

async function buildEvidence(runDir) {
  const manifestPath = path.join(runDir, 'manifest.json');
  const reviewPath = path.join(runDir, 'review.json');
  const preflightPath = path.join(runDir, 'publish-preflight.json');
  const [manifestBytes, reviewBytes, preflightBytes] = await Promise.all([
    readFile(manifestPath),
    readFile(reviewPath),
    readFile(preflightPath),
  ]);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const reviews = JSON.parse(reviewBytes.toString('utf8'));
  const preflight = JSON.parse(preflightBytes.toString('utf8'));

  if (!Array.isArray(manifest.assets) || !Array.isArray(manifest.generations)) {
    throw new Error('manifest must contain assets and generations arrays');
  }
  if (!Array.isArray(reviews)) throw new Error('review.json must contain an array');
  if (JSON.stringify(reviews) !== JSON.stringify(manifest.reviews)) {
    throw new Error('review.json does not match manifest.reviews');
  }
  if (JSON.stringify(preflight) !== JSON.stringify(manifest.publishPreflight)) {
    throw new Error('publish-preflight.json does not match manifest.publishPreflight');
  }
  if (!manifest.sourceImagePath) throw new Error('manifest.sourceImagePath is required');
  if (!manifest.selectedDirection?.id || !manifest.selectedDirection?.directionId) {
    throw new Error('manifest.selectedDirection is required');
  }
  if (!manifest.usage) throw new Error('manifest.usage is required');

  const sourceSha256 = await sha256File(manifest.sourceImagePath);
  const assets = await Promise.all(manifest.assets.map(async (asset) => {
    const generation = manifest.generations.filter((item) => item.assetId === asset.id).at(-1);
    const outputPath = generation?.outputPaths?.[0];
    if (!outputPath) throw new Error('No generated output path for asset ' + asset.id);
    assertInside(runDir, outputPath, 'Asset output');
    await stat(outputPath);
    return {
      assetId: asset.id,
      role: asset.role,
      width: asset.width,
      height: asset.height,
      outputPath,
      outputSha256: await sha256File(outputPath),
    };
  }));

  const allFiles = await walkFiles(runDir);
  const files = await Promise.all(
    allFiles
      .filter((filePath) => {
        const name = path.basename(filePath);
        return name !== EVIDENCE_NAME && name !== SIDECAR_NAME && name !== TEMP_NAME;
      })
      .sort((left, right) => {
        const leftRelative = path.relative(runDir, left);
        const rightRelative = path.relative(runDir, right);
        return leftRelative.localeCompare(rightRelative);
      })
      .map(async (filePath) => ({
        path: path.relative(runDir, filePath),
        sha256: await sha256File(filePath),
        bytes: (await stat(filePath)).size,
      })),
  );

  return {
    sourcePath: manifest.sourceImagePath,
    sourceSha256,
    manifestSha256: sha256Bytes(manifestBytes),
    mode: manifest.mode,
    state: manifest.state,
    providerMode: manifest.providerMode,
    selectedDirectionId: manifest.selectedDirection.directionId,
    selectedCandidateId: manifest.selectedDirection.id,
    assetCount: manifest.assets.length,
    attempts: manifest.usage.attempts,
    successes: manifest.usage.successes,
    cloudCalls: manifest.usage.cloudCalls,
    providerCalls: manifest.usage.providerCalls,
    reviewPassed: reviews.filter((item) => item.status === 'passed').length,
    reviewFailed: reviews.filter((item) => item.status === 'failed').length,
    publishPreflight: {
      status: preflight.status,
      canAutoPublish: preflight.canAutoPublish,
    },
    assets,
    files,
  };
}

async function verifyEvidence(runDir, expectedEvidence) {
  const evidencePath = path.join(runDir, EVIDENCE_NAME);
  const sidecarPath = path.join(runDir, SIDECAR_NAME);
  const [evidenceBytes, sidecar] = await Promise.all([
    readFile(evidencePath),
    readFile(sidecarPath, 'utf8'),
  ]);
  const actualEvidence = JSON.parse(evidenceBytes.toString('utf8'));
  if (JSON.stringify(actualEvidence) !== JSON.stringify(expectedEvidence)) {
    throw new Error('Evidence content is stale or inconsistent with the run directory');
  }
  const expectedSidecar = sha256Bytes(evidenceBytes) + '  ' + EVIDENCE_NAME + '\n';
  if (sidecar !== expectedSidecar) throw new Error('Evidence sidecar does not match the evidence file');
  if (actualEvidence.files.some((item) => item.path === EVIDENCE_NAME || item.path.endsWith(path.sep + EVIDENCE_NAME))) {
    throw new Error('Evidence file must not include itself in files');
  }
  return {
    runDir,
    evidencePath,
    sha256: sha256Bytes(evidenceBytes),
    bytes: evidenceBytes.length,
    fileCount: actualEvidence.files.length,
    verified: true,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  const evidence = await buildEvidence(args.runDir);
  if (args.verify) {
    console.log(JSON.stringify(await verifyEvidence(args.runDir, evidence), null, 2));
    return;
  }

  const evidencePath = path.join(args.runDir, EVIDENCE_NAME);
  const sidecarPath = path.join(args.runDir, SIDECAR_NAME);
  const tempPath = path.join(args.runDir, TEMP_NAME);
  const evidenceBytes = Buffer.from(JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  await writeFile(tempPath, evidenceBytes);
  await rename(tempPath, evidencePath);
  await writeFile(sidecarPath, sha256Bytes(evidenceBytes) + '  ' + EVIDENCE_NAME + '\n', 'utf8');
  console.log(JSON.stringify(await verifyEvidence(args.runDir, evidence), null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
