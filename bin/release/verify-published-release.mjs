import { createHash } from 'node:crypto';
import { validateInfo } from './update-contract.mjs';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseReleaseTag, v114MaintenanceTagPattern } from './validate-release.mjs';

const fail = (message) => {
  throw new Error(message);
};

const isPlainObject = (value) =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const normalizeBody = (body) =>
  String(body ?? '')
    .replace(/\r\n?/g, '\n')
    .trimEnd();
const sha256DigestPattern = /^sha256:[0-9a-f]{64}$/i;
export const v2StableTagPattern = /^v2\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export const isV2StableTag = (tag) =>
  typeof tag === 'string' && v2StableTagPattern.test(tag);

export const findPublishedV2StableRelease = (releases) => {
  if (!Array.isArray(releases)) {
    fail('GitHub Releases response must be an array');
  }
  for (const release of releases) {
    if (!isPlainObject(release)) {
      fail('GitHub Releases response entries must be plain objects');
    }
    if (typeof release.draft !== 'boolean') {
      fail('GitHub Releases response entry must include a boolean draft field');
    }
    if (typeof release.prerelease !== 'boolean') {
      fail('GitHub Releases response entry must include a boolean prerelease field');
    }
    if (release.draft) {
      if (
        release.tag_name !== null &&
        release.tag_name !== undefined &&
        typeof release.tag_name !== 'string'
      ) {
        fail('GitHub Releases response entry must include a string tag_name');
      }
      continue;
    }
    if (typeof release.tag_name !== 'string' || release.tag_name.trim() === '') {
      fail('Published GitHub Release entry must include a non-empty string tag_name');
    }
    if (!release.prerelease && isV2StableTag(release.tag_name)) {
      return release;
    }
  }
  return null;
};

export const assertNoPublishedV2StableRelease = (releases, { context = 'main-recovery' } = {}) => {
  if (context !== 'main-recovery' && context !== 'missing-latest') {
    fail('--context must be main-recovery or missing-latest');
  }
  const publishedV2Stable = findPublishedV2StableRelease(releases);
  if (publishedV2Stable) {
    if (context === 'missing-latest') {
      fail(
        `GitHub /releases/latest returned 404 while published v2 stable release ${publishedV2Stable.tag_name} exists; refusing to treat Latest as absent.`
      );
    }
    fail(
      `Post-GA v1 recovery on refs/heads/main is blocked once a v2 stable release is published; use refs/heads/maint/1.14 for v1.14.z maintenance recovery. (Observed published v2 stable release: ${publishedV2Stable.tag_name})`
    );
  }
  return { publishedV2StableFound: false, inspectedReleases: releases.length };
};

export const validateLatestReleasePayload = (latestRelease) => {
  if (!isPlainObject(latestRelease)) {
    fail('GitHub Latest Release response must be a plain object');
  }
  if (typeof latestRelease.tag_name !== 'string' || latestRelease.tag_name.trim() === '') {
    fail('GitHub Latest Release response must include a non-empty string tag_name');
  }
  if (
    typeof latestRelease.id !== 'number' ||
    !Number.isSafeInteger(latestRelease.id) ||
    latestRelease.id <= 0
  ) {
    fail('GitHub Latest Release response must include a positive integer id');
  }
  return { tag: latestRelease.tag_name, id: latestRelease.id };
};

const validateExpectedLatestOptions = ({
  expectedLatestTag = null,
  expectedLatestId = null,
  allowNoLatestRelease = false,
}) => {
  const hasExpectedTag = expectedLatestTag !== null && expectedLatestTag !== undefined;
  const hasExpectedId = expectedLatestId !== null && expectedLatestId !== undefined;
  if (hasExpectedTag !== hasExpectedId) {
    fail('--expected-latest-tag and --expected-latest-id must be provided together');
  }
  if (!hasExpectedTag) return null;
  if (typeof expectedLatestTag !== 'string' || expectedLatestTag.trim() === '') {
    fail('--expected-latest-tag must be a non-empty string');
  }
  if (/[\r\n]/.test(expectedLatestTag)) {
    fail('--expected-latest-tag must not contain newlines');
  }
  if (
    typeof expectedLatestId !== 'number' ||
    !Number.isSafeInteger(expectedLatestId) ||
    expectedLatestId <= 0
  ) {
    fail('--expected-latest-id must be a positive integer');
  }
  if (allowNoLatestRelease) {
    fail(
      '--expected-latest-tag and --expected-latest-id cannot be combined with --allow-no-latest-release'
    );
  }
  return { tag: expectedLatestTag, id: expectedLatestId };
};

export const expectedReleaseAssetNames = (tag) => {
  parseReleaseTag(tag);
  const prefix = `cpa-manager-plus_${tag}`;
  return [
    'checksums.txt',
    'release-info.json',
    `${prefix}_darwin_amd64.tar.gz`,
    `${prefix}_darwin_arm64.tar.gz`,
    `${prefix}_linux_amd64.tar.gz`,
    `${prefix}_linux_arm64.tar.gz`,
    `${prefix}_windows_amd64.zip`,
    `${prefix}_windows_arm64.zip`,
    'management.html',
  ].sort((left, right) => left.localeCompare(right));
};

const sha256File = (filePath) =>
  `sha256:${createHash('sha256').update(readFileSync(filePath)).digest('hex')}`;

const assetRecord = (filePath) => {
  const stats = statSync(filePath);
  if (!stats.isFile() || stats.size === 0) fail(`Expected a non-empty release asset: ${filePath}`);

  return {
    name: path.basename(filePath),
    size: stats.size,
    digest: sha256File(filePath),
    filePath,
  };
};

export const buildExpectedReleaseAssets = (assetsDir, tag) => {
  validateInfo(JSON.parse(readFileSync(path.join(assetsDir, 'release-info.json'), 'utf8')), tag);
  const managementPath = path.join(assetsDir, 'management.html');
  const nativeDir = path.join(assetsDir, 'native');
  const nativeAssets = readdirSync(nativeDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => assetRecord(path.join(nativeDir, entry.name)));
  const assets = [
    assetRecord(managementPath),
    assetRecord(path.join(assetsDir, 'release-info.json')),
    ...nativeAssets,
  ].sort((left, right) => left.name.localeCompare(right.name));
  const actualNames = assets.map(({ name }) => name);
  const expectedNames = expectedReleaseAssetNames(tag);
  if (
    actualNames.length !== expectedNames.length ||
    actualNames.some((name, index) => name !== expectedNames[index])
  ) {
    fail(
      `Built release asset set mismatch: expected ${expectedNames.join(', ')}, received ${actualNames.join(', ')}`
    );
  }
  return assets;
};

const verifyReleaseIdentity = ({
  release,
  tag,
  prerelease,
  body,
  draft,
  maintenance = false,
  latestRelease = null,
  allowNoLatestRelease = false,
  expectedLatestTag = null,
  expectedLatestId = null,
}) => {
  parseReleaseTag(tag);
  const expectedLatest = validateExpectedLatestOptions({
    expectedLatestTag,
    expectedLatestId,
    allowNoLatestRelease,
  });
  if (maintenance) {
    if (!v114MaintenanceTagPattern.test(tag)) {
      fail(`Maintenance verification requires canonical stable v1.14.z tag; received ${tag}`);
    }
    if (prerelease) {
      fail(`Maintenance release ${tag} cannot be a prerelease`);
    }
  }
  if (!release || typeof release !== 'object') fail('GitHub Release response must be an object');
  if (latestRelease !== null && latestRelease !== undefined) {
    validateLatestReleasePayload(latestRelease);
  }
  if (maintenance) {
    if (release.make_latest === 'true' || release.make_latest === true) {
      fail(`Maintenance release ${tag} must not be marked as GitHub Latest`);
    }
    if (!draft) {
      if (expectedLatest) {
        if (
          expectedLatest.tag === tag ||
          (release.id !== undefined && expectedLatest.id === release.id)
        ) {
          fail(`Expected GitHub Latest must not match maintenance release ${tag}`);
        }
        if (latestRelease === null || latestRelease === undefined) {
          fail(
            `GitHub Latest Release disappeared during maintenance release ${tag}: expected ${expectedLatest.tag} (id ${expectedLatest.id})`
          );
        }
      }
      if (latestRelease === null || latestRelease === undefined) {
        if (!allowNoLatestRelease) {
          fail(
            'Published maintenance release verification requires --latest-release-json (or --allow-no-latest-release on observed HTTP 404)'
          );
        }
      } else {
        if (
          latestRelease.tag_name === tag ||
          (release.id !== undefined && latestRelease.id === release.id)
        ) {
          fail(`Maintenance release ${tag} must not become GitHub Latest`);
        }
        if (
          expectedLatest &&
          (latestRelease.tag_name !== expectedLatest.tag || latestRelease.id !== expectedLatest.id)
        ) {
          fail(
            `GitHub Latest Release drifted during maintenance release ${tag}: expected ${expectedLatest.tag} (id ${expectedLatest.id}), observed ${latestRelease.tag_name} (id ${latestRelease.id})`
          );
        }
      }
    }
  }
  if (release.tag_name !== tag) {
    fail(`Existing GitHub Release tag mismatch: expected ${tag}, received ${release.tag_name}`);
  }
  if (release.draft !== draft) {
    fail(
      `Existing GitHub Release ${tag} draft mismatch: expected ${draft}, received ${release.draft}`
    );
  }
  if (release.prerelease !== prerelease) {
    fail(
      `Existing GitHub Release prerelease mismatch: expected ${prerelease}, received ${release.prerelease}`
    );
  }
  if (draft) {
    if (release.published_at !== null) {
      fail(`Existing GitHub Release ${tag} draft has an unexpected published_at value`);
    }
  } else if (typeof release.published_at !== 'string' || release.published_at.trim() === '') {
    fail(`Existing GitHub Release ${tag} is not published`);
  }
  if (normalizeBody(release.body) !== normalizeBody(body)) {
    fail(`Existing GitHub Release ${tag} body differs from the checked release notes`);
  }
};

const sortedPublishedAssets = (release) => {
  if (!Array.isArray(release.assets)) fail('Existing GitHub Release assets must be an array');
  const assets = [...release.assets].sort((left, right) =>
    String(left.name).localeCompare(String(right.name))
  );
  for (let index = 1; index < assets.length; index += 1) {
    if (assets[index - 1].name === assets[index].name) {
      fail(`Existing GitHub Release contains duplicate asset name: ${assets[index].name}`);
    }
  }
  return assets;
};

const verifyUploadedAssetMetadata = (asset) => {
  if (asset.state !== 'uploaded') {
    fail(`Existing GitHub Release asset ${asset.name || '<unnamed>'} is not uploaded`);
  }
  if (!Number.isInteger(asset.size) || asset.size <= 0) {
    fail(`Existing GitHub Release asset ${asset.name || '<unnamed>'} has an invalid size`);
  }
  if (typeof asset.digest !== 'string' || !sha256DigestPattern.test(asset.digest)) {
    fail(`Existing GitHub Release asset ${asset.name || '<unnamed>'} has no valid SHA-256 digest`);
  }
};

const verifyReleaseAssets = ({ release, tag, assets, allowMissingAssets }) => {
  const actualAssets = sortedPublishedAssets(release);
  const expectedByName = new Map(assets.map((asset) => [asset.name, asset]));

  for (const actual of actualAssets) {
    const expected = expectedByName.get(actual.name);
    if (!expected) fail(`Existing GitHub Release contains unexpected asset: ${actual.name}`);
    verifyUploadedAssetMetadata(actual);
    if (actual.size !== expected.size) {
      fail(
        `Existing GitHub Release asset ${actual.name} size mismatch: expected ${expected.size}, received ${actual.size}`
      );
    }
    if (actual.digest !== expected.digest) {
      fail(
        `Existing GitHub Release asset ${actual.name} digest mismatch: expected ${expected.digest}, received ${actual.digest}`
      );
    }
  }

  const actualNames = new Set(actualAssets.map(({ name }) => name));
  const missingAssets = assets
    .filter(({ name }) => !actualNames.has(name))
    .map(({ name, filePath }) => ({ name, filePath }));
  if (missingAssets.length > 0 && !allowMissingAssets) {
    fail(
      `Existing GitHub Release asset count mismatch: expected ${assets.length}, received ${actualAssets.length}`
    );
  }
  if (missingAssets.length > 0 && release.immutable === true) {
    fail(`Existing GitHub Release ${tag} is immutable and cannot resume missing assets`);
  }

  return {
    expectedAssets: assets.length,
    publishedAssets: actualAssets.length,
    missingAssets,
    complete: missingAssets.length === 0,
    immutable: release.immutable === true,
  };
};

export const verifyPublishedRelease = ({
  release,
  tag,
  prerelease,
  body,
  assets,
  allowMissingAssets = false,
  maintenance = false,
  latestRelease = null,
  allowNoLatestRelease = false,
  expectedLatestTag = null,
  expectedLatestId = null,
}) => {
  verifyReleaseIdentity({
    release,
    tag,
    prerelease,
    body,
    draft: false,
    maintenance,
    latestRelease,
    allowNoLatestRelease,
    expectedLatestTag,
    expectedLatestId,
  });
  return verifyReleaseAssets({ release, tag, assets, allowMissingAssets });
};

export const verifyDraftRelease = ({
  release,
  tag,
  prerelease,
  body,
  assets,
  allowMissingAssets = false,
  maintenance = false,
  latestRelease = null,
  allowNoLatestRelease = false,
  expectedLatestTag = null,
  expectedLatestId = null,
}) => {
  verifyReleaseIdentity({
    release,
    tag,
    prerelease,
    body,
    draft: true,
    maintenance,
    latestRelease,
    allowNoLatestRelease,
    expectedLatestTag,
    expectedLatestId,
  });
  return verifyReleaseAssets({
    release,
    tag,
    assets,
    allowMissingAssets,
  });
};

export const verifyPublishedReleaseMetadata = ({
  release,
  tag,
  prerelease,
  body,
  maintenance = false,
  latestRelease = null,
  allowNoLatestRelease = false,
  expectedLatestTag = null,
  expectedLatestId = null,
}) => {
  verifyReleaseIdentity({
    release,
    tag,
    prerelease,
    body,
    draft: false,
    maintenance,
    latestRelease,
    allowNoLatestRelease,
    expectedLatestTag,
    expectedLatestId,
  });
  const actualAssets = sortedPublishedAssets(release);
  const expectedNames = expectedReleaseAssetNames(tag);
  if (actualAssets.length !== expectedNames.length) {
    fail(
      `Existing GitHub Release asset count mismatch: expected ${expectedNames.length}, received ${actualAssets.length}`
    );
  }

  for (let index = 0; index < expectedNames.length; index += 1) {
    const actual = actualAssets[index];
    if (actual.name !== expectedNames[index]) {
      fail(
        `Existing GitHub Release asset mismatch: expected ${expectedNames[index]}, received ${actual.name}`
      );
    }
    verifyUploadedAssetMetadata(actual);
  }

  return {
    expectedAssets: expectedNames.length,
    publishedAssets: actualAssets.length,
    missingAssets: [],
    complete: true,
    immutable: release.immutable === true,
  };
};

const parseArguments = (argumentsList) => {
  const options = {};
  for (let index = 0; index < argumentsList.length; index += 1) {
    const name = argumentsList[index];
    if (!name?.startsWith('--')) fail('Expected --name value arguments');
    const key = name.slice(2);
    if (options[key] !== undefined) fail(`Duplicate argument: ${name}`);
    if (key === 'maintenance' || key === 'allow-no-latest-release') {
      const next = argumentsList[index + 1];
      if (next === undefined || next.startsWith('--')) {
        options[key] = 'true';
        continue;
      }
      options[key] = next;
      index += 1;
      continue;
    }
    const value = argumentsList[index + 1];
    if (value === undefined) fail('Expected --name value arguments');
    options[key] = value;
    index += 1;
  }
  return options;
};

const requiredOption = (options, name) => {
  if (options[name] === undefined) fail(`Missing required argument: --${name}`);
  return options[name];
};

const booleanOption = (options, name, fallback = false) => {
  const value = options[name];
  if (value === undefined) return fallback;
  if (value !== 'true' && value !== 'false') fail(`--${name} must be true or false`);
  return value === 'true';
};

const parsePositiveIntegerOption = (value, name) => {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) {
    fail(`--${name} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    fail(`--${name} must be a positive integer`);
  }
  return parsed;
};

const runCli = () => {
  const options = parseArguments(process.argv.slice(2));
  const allowed = new Set([
    'tag',
    'assets-dir',
    'body-path',
    'release-json',
    'latest-release-json',
    'allow-no-latest-release',
    'expected-latest-tag',
    'expected-latest-id',
    'releases-json',
    'context',
    'prerelease',
    'maintenance',
    'mode',
    'allow-missing-assets',
    'result-path',
  ]);
  const unknown = Object.keys(options).filter((key) => !allowed.has(key));
  if (unknown.length > 0) fail(`Unknown arguments: ${unknown.map((key) => `--${key}`).join(', ')}`);

  const mode = options.mode || 'artifact';
  if (mode === 'check-no-v2-stable') {
    const allowedFenceOptions = new Set(['mode', 'releases-json', 'context']);
    const unexpectedFenceOptions = Object.keys(options).filter(
      (key) => !allowedFenceOptions.has(key)
    );
    if (unexpectedFenceOptions.length > 0) {
      fail(
        `Arguments not allowed for --mode check-no-v2-stable: ${unexpectedFenceOptions
          .map((key) => `--${key}`)
          .join(', ')}`
      );
    }
    const releasesJsonPath = requiredOption(options, 'releases-json');
    const releases = JSON.parse(readFileSync(releasesJsonPath, 'utf8'));
    const context = options.context ?? 'main-recovery';
    const result = assertNoPublishedV2StableRelease(releases, { context });
    console.log(
      `No published v2 stable release found in ${result.inspectedReleases} inspected release(s).`
    );
    return;
  }
  if (mode !== 'artifact' && mode !== 'draft' && mode !== 'metadata') {
    fail('--mode must be artifact, draft, metadata, or check-no-v2-stable');
  }
  if (options['releases-json'] !== undefined || options.context !== undefined) {
    fail('--releases-json and --context are only valid with --mode check-no-v2-stable');
  }

  const tag = requiredOption(options, 'tag');
  const bodyPath = requiredOption(options, 'body-path');
  const releaseJsonPath = requiredOption(options, 'release-json');
  const prerelease = booleanOption(options, 'prerelease');
  const maintenance = booleanOption(options, 'maintenance', false);
  const allowNoLatestRelease = booleanOption(options, 'allow-no-latest-release', false);
  const hasExpectedLatestTag = options['expected-latest-tag'] !== undefined;
  const hasExpectedLatestId = options['expected-latest-id'] !== undefined;
  if (hasExpectedLatestTag !== hasExpectedLatestId) {
    fail('--expected-latest-tag and --expected-latest-id must be provided together');
  }
  const expectedLatestTag = hasExpectedLatestTag ? options['expected-latest-tag'] : null;
  const expectedLatestId = hasExpectedLatestId
    ? parsePositiveIntegerOption(options['expected-latest-id'], 'expected-latest-id')
    : null;

  const release = JSON.parse(readFileSync(releaseJsonPath, 'utf8'));
  const hasLatestReleaseJson = options['latest-release-json'] !== undefined;
  const latestRelease = hasLatestReleaseJson
    ? JSON.parse(readFileSync(options['latest-release-json'], 'utf8'))
    : null;
  if (hasLatestReleaseJson && (latestRelease === null || latestRelease === undefined)) {
    fail('GitHub Latest Release response must be a plain object');
  }
  const body = readFileSync(bodyPath, 'utf8');
  const result =
    mode === 'metadata'
      ? verifyPublishedReleaseMetadata({
          release,
          tag,
          prerelease,
          body,
          maintenance,
          latestRelease,
          allowNoLatestRelease,
          expectedLatestTag,
          expectedLatestId,
        })
      : mode === 'draft'
        ? verifyDraftRelease({
            release,
            tag,
            prerelease,
            body,
            assets: buildExpectedReleaseAssets(requiredOption(options, 'assets-dir'), tag),
            allowMissingAssets: booleanOption(options, 'allow-missing-assets'),
            maintenance,
            latestRelease,
            allowNoLatestRelease,
            expectedLatestTag,
            expectedLatestId,
          })
        : verifyPublishedRelease({
            release,
            tag,
            prerelease,
            body,
            assets: buildExpectedReleaseAssets(requiredOption(options, 'assets-dir'), tag),
            allowMissingAssets: booleanOption(options, 'allow-missing-assets'),
            maintenance,
            latestRelease,
            allowNoLatestRelease,
            expectedLatestTag,
            expectedLatestId,
          });

  if (options['result-path']) {
    writeFileSync(options['result-path'], `${JSON.stringify(result, null, 2)}\n`);
  }
  console.log(
    `Existing GitHub Release ${tag} has ${result.publishedAssets}/${result.expectedAssets} checked assets${
      result.complete ? '' : `; ${result.missingAssets.length} may be resumed`
    }${result.immutable ? ' and is immutable' : ''}.`
  );
  if (!result.immutable) {
    console.warn(
      `::warning::GitHub Release ${tag} is mutable; enable Immutable Releases before the next production tag.`
    );
  }
};

const entryPoint = process.argv[1]
  ? fileURLToPath(import.meta.url) ===
    (existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : path.resolve(process.argv[1]))
  : false;
if (entryPoint) {
  try {
    runCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
