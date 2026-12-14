import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateReleaseInfo } from '../bin/release/generate-release-info.mjs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildExpectedReleaseAssets,
  expectedReleaseAssetNames,
  verifyDraftRelease,
  verifyPublishedRelease,
  verifyPublishedReleaseMetadata,
} from '../bin/release/verify-published-release.mjs';

const tag = 'v1.2.3-beta.1';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporaryDirectories = [];

const makeReleaseFixture = (fixtureTag = tag) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cpamp-published-release-'));
  temporaryDirectories.push(directory);
  const nativeDirectory = path.join(directory, 'native');
  mkdirSync(nativeDirectory);

  for (const assetName of expectedReleaseAssetNames(fixtureTag)) {
    const assetPath = ['management.html', 'release-info.json'].includes(assetName)
      ? path.join(directory, assetName)
      : path.join(nativeDirectory, assetName);
    const info =
      assetName === 'release-info.json'
        ? generateReleaseInfo(
            fixtureTag,
            'a'.repeat(40),
            '<!-- cpamp-update\n' +
              JSON.stringify({
                summary: { zh: '更新', en: 'Update' },
                update: {
                  breaking: false,
                  migration_required: false,
                  minimum_direct_upgrade_version: null,
                  upgrade_guide_url:
                    'https://github.com/seakee/CPA-Manager-Plus/releases/tag/' + fixtureTag,
                },
                compatibility: { minimum_cpa_version: null },
              }) +
              '\n-->'
          )
        : null;
    writeFileSync(assetPath, info ? JSON.stringify(info) : `${assetName}\n`);
  }
  return directory;
};

const publishedAsset = ({ name, size, digest }) => ({
  name,
  size,
  digest,
  state: 'uploaded',
});

const makePublishedRelease = ({ assets, overrides = {} }) => ({
  tag_name: tag,
  draft: false,
  prerelease: true,
  immutable: true,
  published_at: '2026-08-12T00:00:00Z',
  body: '# Release\n',
  assets: assets.map(publishedAsset),
  ...overrides,
});

const makeDraftRelease = ({ assets, overrides = {} }) => ({
  tag_name: tag,
  draft: true,
  prerelease: true,
  immutable: false,
  published_at: null,
  body: '# Release\n',
  assets: assets.map(publishedAsset),
  ...overrides,
});

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('published release verification', () => {
  it('builds the complete deterministic asset manifest and accepts an exact Release', () => {
    const assets = buildExpectedReleaseAssets(makeReleaseFixture(), tag);
    expect(assets.map((asset) => asset.name)).toEqual(expectedReleaseAssetNames(tag));

    expect(
      verifyPublishedRelease({
        release: makePublishedRelease({ assets }),
        tag,
        prerelease: true,
        body: '# Release\n',
        assets,
      })
    ).toEqual({
      expectedAssets: 9,
      publishedAssets: 9,
      missingAssets: [],
      complete: true,
      immutable: true,
    });
  });

  it('accepts a complete draft Release before final publication', () => {
    const assets = buildExpectedReleaseAssets(makeReleaseFixture(), tag);

    expect(
      verifyDraftRelease({
        release: makeDraftRelease({ assets }),
        tag,
        prerelease: true,
        body: '# Release\n',
        assets,
      })
    ).toEqual({
      expectedAssets: 9,
      publishedAssets: 9,
      missingAssets: [],
      complete: true,
      immutable: false,
    });
  });

  it('allows a draft with matching missing assets to be completed', () => {
    const assets = buildExpectedReleaseAssets(makeReleaseFixture(), tag);
    const release = makeDraftRelease({ assets: assets.slice(1) });

    expect(() =>
      verifyDraftRelease({
        release,
        tag,
        prerelease: true,
        body: '# Release\n',
        assets,
      })
    ).toThrow('asset count mismatch');

    expect(
      verifyDraftRelease({
        release,
        tag,
        prerelease: true,
        body: '# Release\n',
        assets,
        allowMissingAssets: true,
      })
    ).toMatchObject({
      expectedAssets: 9,
      publishedAssets: 8,
      missingAssets: [{ name: assets[0].name, filePath: assets[0].filePath }],
      complete: false,
      immutable: false,
    });
  });

  it('allows only a matching missing-asset subset during an approved rerun', () => {
    const assets = buildExpectedReleaseAssets(makeReleaseFixture(), tag);
    const release = makePublishedRelease({
      assets: assets.slice(1),
      overrides: { immutable: false },
    });

    expect(() =>
      verifyPublishedRelease({
        release,
        tag,
        prerelease: true,
        body: '# Release',
        assets,
      })
    ).toThrow('asset count mismatch');

    expect(
      verifyPublishedRelease({
        release,
        tag,
        prerelease: true,
        body: '# Release',
        assets,
        allowMissingAssets: true,
      })
    ).toMatchObject({
      expectedAssets: 9,
      publishedAssets: 8,
      missingAssets: [{ name: assets[0].name, filePath: assets[0].filePath }],
      complete: false,
    });

    expect(() =>
      verifyPublishedRelease({
        release: makePublishedRelease({ assets: assets.slice(1) }),
        tag,
        prerelease: true,
        body: '# Release',
        assets,
        allowMissingAssets: true,
      })
    ).toThrow('is immutable and cannot resume');
  });

  it('rejects unexpected, digest-mismatched, or size-mismatched existing assets', () => {
    const assets = buildExpectedReleaseAssets(makeReleaseFixture(), tag);
    const assertRejected = (release, message) =>
      expect(() =>
        verifyPublishedRelease({
          release,
          tag,
          prerelease: true,
          body: '# Release',
          assets,
          allowMissingAssets: true,
        })
      ).toThrow(message);

    assertRejected(
      makePublishedRelease({
        assets: [...assets.slice(1), { ...assets[0], name: 'unexpected.tar.gz' }],
      }),
      'unexpected asset'
    );
    assertRejected(
      makePublishedRelease({
        assets: assets.map((asset, index) =>
          index === 0 ? { ...asset, digest: `sha256:${'0'.repeat(64)}` } : asset
        ),
      }),
      'digest mismatch'
    );
    assertRejected(
      makePublishedRelease({
        assets: assets.map((asset, index) =>
          index === 0 ? { ...asset, size: asset.size + 1 } : asset
        ),
      }),
      'size mismatch'
    );
  });

  it('rejects body and published-state drift', () => {
    const assets = buildExpectedReleaseAssets(makeReleaseFixture(), tag);
    const assertRejected = (release, message) =>
      expect(() =>
        verifyPublishedRelease({
          release,
          tag,
          prerelease: true,
          body: '# Release',
          assets,
        })
      ).toThrow(message);

    assertRejected(
      makePublishedRelease({ assets, overrides: { body: '# Other' } }),
      'body differs'
    );
    assertRejected(makePublishedRelease({ assets, overrides: { draft: true } }), 'draft mismatch');
    assertRejected(
      makePublishedRelease({ assets, overrides: { prerelease: false } }),
      'prerelease mismatch'
    );
    assertRejected(
      makePublishedRelease({ assets, overrides: { published_at: null } }),
      'is not published'
    );

    expect(() =>
      verifyDraftRelease({
        release: makeDraftRelease({ assets, overrides: { published_at: '2026-08-12T00:00:00Z' } }),
        tag,
        prerelease: true,
        body: '# Release',
        assets,
      })
    ).toThrow('draft has an unexpected published_at value');
  });

  it('requires a complete healthy asset set for Telegram recovery', () => {
    const assets = buildExpectedReleaseAssets(makeReleaseFixture(), tag);
    expect(
      verifyPublishedReleaseMetadata({
        release: makePublishedRelease({ assets }),
        tag,
        prerelease: true,
        body: '# Release',
      })
    ).toMatchObject({ complete: true, expectedAssets: 9, publishedAssets: 9 });

    expect(() =>
      verifyPublishedReleaseMetadata({
        release: makePublishedRelease({ assets: assets.slice(1) }),
        tag,
        prerelease: true,
        body: '# Release',
      })
    ).toThrow('asset count mismatch');

    const invalidAssets = assets.map(publishedAsset);
    invalidAssets[0] = { ...invalidAssets[0], state: 'new' };
    expect(() =>
      verifyPublishedReleaseMetadata({
        release: makePublishedRelease({ assets, overrides: { assets: invalidAssets } }),
        tag,
        prerelease: true,
        body: '# Release',
      })
    ).toThrow('is not uploaded');
  });

  it('verifies canonical v1.14.z maintenance releases without expecting GitHub Latest', () => {
    const maintTag = 'v1.14.13';
    const fixtureDir = makeReleaseFixture(maintTag);
    const assets = buildExpectedReleaseAssets(fixtureDir, maintTag);
    const maintPublished = makePublishedRelease({
      assets,
      overrides: { id: 11413, tag_name: maintTag, prerelease: false },
    });
    const maintDraft = makeDraftRelease({
      assets,
      overrides: { id: 11413, tag_name: maintTag, prerelease: false },
    });
    const v2Latest = { id: 20000, tag_name: 'v2.0.0' };

    expect(
      verifyPublishedRelease({
        release: maintPublished,
        tag: maintTag,
        prerelease: false,
        body: '# Release\n',
        assets,
        maintenance: true,
        latestRelease: v2Latest,
      })
    ).toMatchObject({ complete: true, expectedAssets: 9, publishedAssets: 9 });

    expect(
      verifyDraftRelease({
        release: maintDraft,
        tag: maintTag,
        prerelease: false,
        body: '# Release\n',
        assets,
        maintenance: true,
      })
    ).toMatchObject({ complete: true, expectedAssets: 9, publishedAssets: 9 });

    expect(
      verifyPublishedReleaseMetadata({
        release: maintPublished,
        tag: maintTag,
        prerelease: false,
        body: '# Release\n',
        maintenance: true,
        latestRelease: v2Latest,
      })
    ).toMatchObject({ complete: true, expectedAssets: 9, publishedAssets: 9 });

    expect(() =>
      verifyPublishedRelease({
        release: { ...maintPublished, make_latest: 'true' },
        tag: maintTag,
        prerelease: false,
        body: '# Release\n',
        assets,
        maintenance: true,
      })
    ).toThrow('must not be marked as GitHub Latest');

    expect(() =>
      verifyPublishedReleaseMetadata({
        release: maintPublished,
        tag: maintTag,
        prerelease: false,
        body: '# Release\n',
        maintenance: true,
        latestRelease: { id: 11413, tag_name: maintTag },
      })
    ).toThrow('must not become GitHub Latest');

    for (const [badTag, isPrerelease, expectedError] of [
      ['v1.15.0', false, 'canonical stable v1.14.z tag'],
      ['v2.0.0', false, 'canonical stable v1.14.z tag'],
      ['v1.14.13-rc.1', true, 'canonical stable v1.14.z tag'],
      [maintTag, true, 'cannot be a prerelease'],
    ]) {
      expect(() =>
        verifyPublishedReleaseMetadata({
          release: { ...maintPublished, tag_name: badTag, prerelease: isPrerelease },
          tag: badTag,
          prerelease: isPrerelease,
          body: '# Release\n',
          maintenance: true,
        })
      ).toThrow(expectedError);
    }

    const cliTempDir = mkdtempSync(path.join(tmpdir(), 'cpamp-verify-cli-'));
    temporaryDirectories.push(cliTempDir);
    const bodyPath = path.join(cliTempDir, 'body.md');
    const releaseJsonPath = path.join(cliTempDir, 'release.json');
    const latestJsonPath = path.join(cliTempDir, 'latest.json');
    writeFileSync(bodyPath, '# Release\n');
    writeFileSync(releaseJsonPath, JSON.stringify(maintPublished));
    writeFileSync(latestJsonPath, JSON.stringify(v2Latest));

    const cliOutput = execFileSync(
      'node',
      [
        path.join(repoRoot, 'bin/release/verify-published-release.mjs'),
        '--tag',
        maintTag,
        '--assets-dir',
        fixtureDir,
        '--body-path',
        bodyPath,
        '--release-json',
        releaseJsonPath,
        '--latest-release-json',
        latestJsonPath,
        '--prerelease',
        'false',
        '--maintenance',
        '--allow-missing-assets',
        'false',
      ],
      { encoding: 'utf8' }
    );
    expect(cliOutput).toContain('v1.14.13 has 9/9 checked assets');

    writeFileSync(releaseJsonPath, JSON.stringify({ ...maintPublished, make_latest: 'true' }));
    expect(() =>
      execFileSync(
        'node',
        [
          path.join(repoRoot, 'bin/release/verify-published-release.mjs'),
          '--mode',
          'metadata',
          '--tag',
          maintTag,
          '--body-path',
          bodyPath,
          '--release-json',
          releaseJsonPath,
          '--prerelease',
          'false',
          '--maintenance',
          'true',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      )
    ).toThrow();
  });

  it('fails closed when published maintenance latest-release state is missing or malformed', () => {
    const maintTag = 'v1.14.13';
    const fixtureDir = makeReleaseFixture(maintTag);
    const assets = buildExpectedReleaseAssets(fixtureDir, maintTag);
    const maintPublished = makePublishedRelease({
      assets,
      overrides: { id: 11413, tag_name: maintTag, prerelease: false },
    });
    const maintDraft = makeDraftRelease({
      assets,
      overrides: { id: 11413, tag_name: maintTag, prerelease: false },
    });
    const v2Latest = { id: 20000, tag_name: 'v2.0.0' };

    for (const omittedLatest of [null, undefined]) {
      expect(() =>
        verifyPublishedRelease({
          release: maintPublished,
          tag: maintTag,
          prerelease: false,
          body: '# Release\n',
          assets,
          maintenance: true,
          latestRelease: omittedLatest,
        })
      ).toThrow(
        'Published maintenance release verification requires --latest-release-json (or --allow-no-latest-release on observed HTTP 404)'
      );

      expect(() =>
        verifyPublishedReleaseMetadata({
          release: maintPublished,
          tag: maintTag,
          prerelease: false,
          body: '# Release\n',
          maintenance: true,
          latestRelease: omittedLatest,
        })
      ).toThrow(
        'Published maintenance release verification requires --latest-release-json (or --allow-no-latest-release on observed HTTP 404)'
      );

      expect(
        verifyPublishedRelease({
          release: maintPublished,
          tag: maintTag,
          prerelease: false,
          body: '# Release\n',
          assets,
          maintenance: true,
          latestRelease: omittedLatest,
          allowNoLatestRelease: true,
        })
      ).toMatchObject({ complete: true, expectedAssets: 9, publishedAssets: 9 });

      expect(
        verifyPublishedReleaseMetadata({
          release: maintPublished,
          tag: maintTag,
          prerelease: false,
          body: '# Release\n',
          maintenance: true,
          latestRelease: omittedLatest,
          allowNoLatestRelease: true,
        })
      ).toMatchObject({ complete: true, expectedAssets: 9, publishedAssets: 9 });
    }

    expect(
      verifyDraftRelease({
        release: maintDraft,
        tag: maintTag,
        prerelease: false,
        body: '# Release\n',
        assets,
        maintenance: true,
        latestRelease: null,
        allowNoLatestRelease: false,
      })
    ).toMatchObject({ complete: true, expectedAssets: 9, publishedAssets: 9 });

    expect(
      verifyPublishedRelease({
        release: makePublishedRelease({
          assets,
          overrides: { tag_name: maintTag, prerelease: false },
        }),
        tag: maintTag,
        prerelease: false,
        body: '# Release\n',
        assets,
        maintenance: true,
        latestRelease: v2Latest,
      })
    ).toMatchObject({ complete: true, expectedAssets: 9, publishedAssets: 9 });

    for (const [matchingLatest, label] of [
      [{ id: 20000, tag_name: maintTag }, 'matching tag_name'],
      [{ id: 11413, tag_name: 'v2.0.0' }, 'matching id'],
    ]) {
      expect(() =>
        verifyPublishedRelease({
          release: maintPublished,
          tag: maintTag,
          prerelease: false,
          body: '# Release\n',
          assets,
          maintenance: true,
          latestRelease: matchingLatest,
        })
      ).toThrow('must not become GitHub Latest');

      expect(
        () =>
          verifyPublishedReleaseMetadata({
            release: maintPublished,
            tag: maintTag,
            prerelease: false,
            body: '# Release\n',
            maintenance: true,
            latestRelease: matchingLatest,
          }),
        label
      ).toThrow('must not become GitHub Latest');
    }

    const malformedPayloads = [
      {},
      [],
      'error',
      42,
      true,
      { message: 'API rate limit exceeded' },
      { tag_name: '' },
      { tag_name: '   ', id: 20000 },
      { tag_name: 'v2.0.0' },
      { tag_name: 'v2.0.0', id: '20000' },
      { tag_name: 'v2.0.0', id: 20000.5 },
      { id: 20000 },
    ];
    for (const badLatest of malformedPayloads) {
      expect(() =>
        verifyPublishedRelease({
          release: maintPublished,
          tag: maintTag,
          prerelease: false,
          body: '# Release\n',
          assets,
          maintenance: true,
          latestRelease: badLatest,
          allowNoLatestRelease: true,
        })
      ).toThrow('GitHub Latest Release response must');

      expect(() =>
        verifyPublishedReleaseMetadata({
          release: maintPublished,
          tag: maintTag,
          prerelease: false,
          body: '# Release\n',
          maintenance: true,
          latestRelease: badLatest,
        })
      ).toThrow('GitHub Latest Release response must');

      expect(() =>
        verifyDraftRelease({
          release: maintDraft,
          tag: maintTag,
          prerelease: false,
          body: '# Release\n',
          assets,
          maintenance: true,
          latestRelease: badLatest,
        })
      ).toThrow('GitHub Latest Release response must');
    }

    const cliTempDir = mkdtempSync(path.join(tmpdir(), 'cpamp-verify-latest-cli-'));
    temporaryDirectories.push(cliTempDir);
    const bodyPath = path.join(cliTempDir, 'body.md');
    const releaseJsonPath = path.join(cliTempDir, 'release.json');
    const draftJsonPath = path.join(cliTempDir, 'draft.json');
    const latestJsonPath = path.join(cliTempDir, 'latest.json');
    writeFileSync(bodyPath, '# Release\n');
    writeFileSync(releaseJsonPath, JSON.stringify(maintPublished));
    writeFileSync(draftJsonPath, JSON.stringify(maintDraft));

    const runCli = (args) =>
      execFileSync('node', [path.join(repoRoot, 'bin/release/verify-published-release.mjs'), ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    expect(() =>
      runCli([
        '--tag',
        maintTag,
        '--assets-dir',
        fixtureDir,
        '--body-path',
        bodyPath,
        '--release-json',
        releaseJsonPath,
        '--prerelease',
        'false',
        '--maintenance',
        'true',
        '--allow-missing-assets',
        'false',
      ])
    ).toThrow();

    expect(() =>
      runCli([
        '--mode',
        'metadata',
        '--tag',
        maintTag,
        '--body-path',
        bodyPath,
        '--release-json',
        releaseJsonPath,
        '--prerelease',
        'false',
        '--maintenance',
        'true',
      ])
    ).toThrow();

    expect(
      runCli([
        '--tag',
        maintTag,
        '--assets-dir',
        fixtureDir,
        '--body-path',
        bodyPath,
        '--release-json',
        releaseJsonPath,
        '--prerelease',
        'false',
        '--maintenance',
        '--allow-no-latest-release',
        '--allow-missing-assets',
        'false',
      ])
    ).toContain('v1.14.13 has 9/9 checked assets');

    expect(
      runCli([
        '--mode',
        'metadata',
        '--tag',
        maintTag,
        '--body-path',
        bodyPath,
        '--release-json',
        releaseJsonPath,
        '--prerelease',
        'false',
        '--maintenance',
        'true',
        '--allow-no-latest-release',
        'true',
      ])
    ).toContain('v1.14.13 has 9/9 checked assets');

    expect(
      runCli([
        '--mode',
        'draft',
        '--tag',
        maintTag,
        '--assets-dir',
        fixtureDir,
        '--body-path',
        bodyPath,
        '--release-json',
        draftJsonPath,
        '--prerelease',
        'false',
        '--maintenance',
        'true',
        '--allow-missing-assets',
        'false',
      ])
    ).toContain('v1.14.13 has 9/9 checked assets');

    for (const badPayload of [...malformedPayloads, null, { id: 20000, tag_name: maintTag }, { id: 11413, tag_name: 'v2.0.0' }]) {
      writeFileSync(latestJsonPath, JSON.stringify(badPayload));
      expect(() =>
        runCli([
          '--tag',
          maintTag,
          '--assets-dir',
          fixtureDir,
          '--body-path',
          bodyPath,
          '--release-json',
          releaseJsonPath,
          '--latest-release-json',
          latestJsonPath,
          '--prerelease',
          'false',
          '--maintenance',
          'true',
          '--allow-no-latest-release',
          'true',
          '--allow-missing-assets',
          'false',
        ])
      ).toThrow();
    }

    for (const badFlagArgs of [
      ['--allow-no-latest-release', 'false'],
      ['--allow-no-latest-release', 'invalid'],
    ]) {
      expect(() =>
        runCli([
          '--tag',
          maintTag,
          '--assets-dir',
          fixtureDir,
          '--body-path',
          bodyPath,
          '--release-json',
          releaseJsonPath,
          '--prerelease',
          'false',
          '--maintenance',
          'true',
          ...badFlagArgs,
          '--allow-missing-assets',
          'false',
        ])
      ).toThrow();
    }
  });
});
