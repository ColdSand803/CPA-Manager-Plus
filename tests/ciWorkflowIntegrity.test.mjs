import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateReleaseInfo } from '../bin/release/generate-release-info.mjs';
import {
  buildExpectedReleaseAssets,
  expectedReleaseAssetNames,
} from '../bin/release/verify-published-release.mjs';
import { parse } from 'yaml';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowDir = path.join(repoRoot, '.github', 'workflows');
const readWorkflow = (name) => readFileSync(path.join(workflowDir, name), 'utf8');
const dependabotConfig = readFileSync(path.join(repoRoot, '.github', 'dependabot.yml'), 'utf8');
const pullRequestTemplate = readFileSync(
  path.join(repoRoot, '.github', 'pull_request_template.md'),
  'utf8'
);
const telegramScript = readFileSync(
  path.join(repoRoot, 'bin', 'release', 'send-telegram-release.sh'),
  'utf8'
);

const externalActions = (workflow) =>
  [...workflow.matchAll(/^\s*uses:\s*([^\s#]+)@([^\s#]+)/gm)]
    .map(([, action, ref]) => ({ action, ref }))
    .filter(({ action }) => !action.startsWith('./'));

const jobBlock = (workflow, jobName) => {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  if (start === -1) throw new Error(`Missing workflow job: ${jobName}`);
  const relativeEnd = lines.slice(start + 1).findIndex((line) => /^  \S/.test(line));
  const end = relativeEnd === -1 ? lines.length : start + 1 + relativeEnd;
  return lines.slice(start + 1, end).join('\n');
};

describe('GitHub Actions workflow integrity', () => {
  it('pins every external action to a full commit SHA', () => {
    const workflowFiles = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file));
    const actions = workflowFiles.flatMap((file) => externalActions(readWorkflow(file)));

    expect(actions.length).toBeGreaterThan(0);
    for (const { action, ref } of actions) {
      expect(ref, `${action} must be pinned to a 40-character commit SHA`).toMatch(
        /^[0-9a-f]{40}$/
      );
    }
  });

  it('retargets unsupported pull request targets without executing contributor code', () => {
    const workflow = readWorkflow('main-promotion.yml');
    const targetJob = jobBlock(workflow, 'retarget');

    expect(workflow).toContain('pull_request_target:');
    expect(workflow).toContain('branches-ignore:');
    expect(workflow).toMatch(/branches-ignore:\s*\n\s+- dev\s*\n\s+- v2/);
    expect(workflow).toContain("github.event.pull_request.base.ref != 'dev'");
    expect(workflow).toContain("github.event.pull_request.base.ref != 'v2'");
    expect(workflow).toContain(
      'github.event.pull_request.head.repo.full_name != github.repository'
    );
    expect(targetJob).toContain('PR_TARGET_APP_ID');
    expect(targetJob).toContain('PR_TARGET_PRIVATE_KEY');
    expect(targetJob).toContain('permission-pull-requests: write');
    expect(targetJob).toContain('const targetsV2 = current.base.ref === "v2";');
    expect(targetJob).toContain('targetsDev || targetsV2 || isDevPromotion');
    expect(targetJob).toContain('github.rest.pulls.update');
    expect(targetJob).toContain('base: "dev"');
    expect(targetJob).not.toContain('actions/checkout@');
    expect(targetJob).not.toContain('github.event.pull_request.head.sha');
  });

  it('documents dev and v2 as supported pull request targets', () => {
    expect(pullRequestTemplate).toContain('Community and 1.x maintenance PRs must target `dev`');
    expect(pullRequestTemplate).toContain('Approved v2 implementation\n> PRs target `v2`');
  });

  it('keeps the main promotion check on the pull request merge commit', () => {
    const workflow = readWorkflow('main-promotion.yml');
    const promotionJob = jobBlock(workflow, 'verify-source');

    expect(workflow).toContain('pull_request:');
    expect(workflow).toContain('- main');
    expect(promotionJob).toContain('name: Verify dev promotion source');
    expect(promotionJob).toContain("if: github.event_name == 'pull_request'");
    expect(promotionJob).toContain('HEAD_REPOSITORY');
    expect(promotionJob).toContain('HEAD_REF');
    expect(promotionJob).toContain('main accepts promotions only from');
  });

  it('reruns pull request checks after an automated base change', () => {
    const workflow = readWorkflow('pr-check.yml');
    const trigger = workflow.slice(0, workflow.indexOf('\npermissions:'));

    expect(trigger).toContain('pull_request:');
    expect(trigger).toContain('types:');
    expect(trigger).toContain('- edited');
  });

  it('keeps the Demo build inside the stable required-check aggregate', () => {
    const workflow = readWorkflow('pr-check.yml');
    const demoJob = jobBlock(workflow, 'demo');
    const requiredJob = jobBlock(workflow, 'required');

    expect(demoJob).toContain('name: Demo');
    expect(demoJob).toContain('npm --workspace apps/web run build:demo:bundle');
    expect(demoJob).not.toContain('docs');
    expect(requiredJob).toContain('\n      - demo\n');
    expect(requiredJob).toContain("DEMO_RESULT: ${{ needs['demo'].result }}");
    expect(requiredJob).toContain('"Demo:${DEMO_RESULT}"');
  });

  it('keeps the legacy Pages workflow as a static redirect deployment only', () => {
    const workflow = readWorkflow('demo-pages.yml');
    const buildJob = jobBlock(workflow, 'build');

    expect(workflow).toContain('push:');
    expect(workflow).toMatch(/branches:\s*\n\s+- main\n/);
    expect(workflow).toContain('pages: write');
    expect(workflow).toContain('id-token: write');
    expect(workflow).toMatch(/concurrency:\s*\n\s+group: pages\s*\n\s+cancel-in-progress: false/);
    expect(buildJob).toContain('cp -R bin/pages-redirect/. dist/pages/');
    expect(buildJob).not.toContain('npm ci');
    expect(buildJob).not.toContain('build:demo');
    expect(buildJob).not.toContain('docs:build');
    expect(workflow).not.toContain('apps/docs');
  });

  it('always calls the security workflow and waits for it in Required checks', () => {
    const workflow = parse(readWorkflow('pr-check.yml'));
    const security = parse(readWorkflow('security.yml'));

    expect(workflow.jobs.security.uses).toBe('./.github/workflows/security.yml');
    expect(workflow.jobs.security.if).toBeUndefined();
    expect(workflow.jobs.security['continue-on-error']).toBeUndefined();
    expect(workflow.jobs.required.needs).toContain('security');
    expect(workflow.jobs.required.if).toBe('always()');
    expect(security.on).toHaveProperty('workflow_call');
    expect(security.on).toHaveProperty('schedule');
    expect(security.on).toHaveProperty('workflow_dispatch');
  });

  it.each(['success', 'failure', 'cancelled', 'skipped', '', undefined])(
    'only passes Required checks when Dependency Security succeeds (%s)',
    (securityResult) => {
      const workflow = parse(readWorkflow('pr-check.yml'));
      const step = workflow.jobs.required.steps.find(
        (candidate) => candidate.name === 'Verify applicable checks'
      );
      expect(step.env.SECURITY_RESULT).toBe('${{ needs.security.result }}');
      const env = {
        ...process.env,
        ...Object.fromEntries(Object.keys(step.env).map((key) => [key, 'skipped'])),
      };
      if (securityResult === undefined) delete env.SECURITY_RESULT;
      else env.SECURITY_RESULT = securityResult;

      const result = spawnSync('bash', ['-c', step.run], { env, encoding: 'utf8' });
      expect(result.error).toBeUndefined();
      if (securityResult === 'success') expect(result.status, result.stderr).toBe(0);
      else expect(result.status).not.toBe(0);
    }
  );

  it('keeps release content validation inside the stable required-check aggregate', () => {
    const workflow = readWorkflow('pr-check.yml');
    const releaseJob = jobBlock(workflow, 'release-content');
    const requiredJob = jobBlock(workflow, 'required');

    expect(releaseJob).toContain('name: Release Content');
    expect(releaseJob).toContain('--changed-content --null');
    expect(releaseJob).toContain('--diff-filter=A -z');
    expect(requiredJob).toContain('- release-content');
    expect(requiredJob).toContain("RELEASE_CONTENT_RESULT: ${{ needs['release-content'].result }}");
    expect(requiredJob).toContain('"Release Content:${RELEASE_CONTENT_RESULT}"');
  });

  it('prevents metadata-action from moving the mutable latest tag', () => {
    for (const workflowName of ['release.yml', 'release-publish-recovery.yml']) {
      const workflow = readWorkflow(workflowName);
      expect(workflow).toContain('flavor: |\n            latest=false');
    }
  });

  it('runs repository-level release and installer tests from the root test entry', () => {
    const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(packageJson.scripts.test).toContain('test:web');
    expect(packageJson.scripts.test).toContain('test:repo');
    expect(packageJson.scripts['test:repo']).toBe(
      'vitest run tests/*.test.mjs --exclude tests/nativeControlScripts.test.mjs'
    );
  });

  it('uses NUL-delimited Git paths before classification and release validation', () => {
    const workflow = readWorkflow('pr-check.yml');

    expect(workflow).toContain('git diff --name-only --no-renames -z');
    expect(workflow).toContain('git show --pretty=format: --name-only --no-renames -z');
    expect(workflow).toContain('classify-pr-checks.mjs --null');
  });

  it('serializes every publishing stage behind release preflight', () => {
    const workflow = readWorkflow('release.yml');
    for (const jobName of [
      'build_release_assets',
      'inspect_github_release',
      'build_and_push_docker',
      'publish_github_release',
      'notify_telegram',
    ]) {
      const job = jobBlock(workflow, jobName);
      expect(
        /needs:\s*preflight|needs:[\s\S]*?\n\s+- preflight/.test(job),
        `${jobName} must depend on preflight`
      ).toBe(true);
    }
  });

  it('exposes a serialized dry-run path and rejects legacy release-note fallback', () => {
    const workflow = readWorkflow('release.yml');

    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain('version:');
    expect(workflow).toContain('dry_run=true');
    expect(workflow).toContain(
      "import { parseReleaseTag } from './bin/release/validate-release.mjs'"
    );
    expect(workflow).toContain('group: release-publish');
    expect(workflow).toContain('cancel-in-progress: false');
    expect(workflow).not.toContain('Generate release notes');
    expect(workflow).not.toContain('git log --pretty');
    expect(workflow).not.toContain('previous_tag');
  });

  it('scopes Telegram secrets to the delivery step', () => {
    const workflow = readWorkflow('release.yml');
    const notifyJob = jobBlock(workflow, 'notify_telegram');
    const stepsOffset = notifyJob.indexOf('\n    steps:');
    const jobConfiguration = notifyJob.slice(0, stepsOffset);
    const deliveryStep = notifyJob.slice(notifyJob.indexOf('- name: Send Telegram'));

    expect(jobConfiguration).not.toContain('TELEGRAM_BOT_TOKEN');
    expect(jobConfiguration).not.toContain('TELEGRAM_CHAT_ID');
    expect(deliveryStep).toContain('TELEGRAM_BOT_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}');
    expect(deliveryStep).toContain('TELEGRAM_CHAT_ID: ${{ secrets.TELEGRAM_CHAT_ID }}');
  });

  it('keeps published Release reruns idempotent and fail-closed', () => {
    const workflow = readWorkflow('release.yml');
    const inspectJob = jobBlock(workflow, 'inspect_github_release');
    const dockerJob = jobBlock(workflow, 'build_and_push_docker');
    const publishJob = jobBlock(workflow, 'publish_github_release');

    expect(inspectJob).toContain('name: Resolve GitHub Release state');
    expect(inspectJob).toContain('bin/release/verify-published-release.mjs');
    expect(inspectJob).toContain('--allow-missing-assets "${allow_missing}"');
    expect(inspectJob).toContain('only missing assets will be uploaded');
    expect(inspectJob).toContain('matching_release_count');
    expect(inspectJob).toContain('multiple entries for ${RELEASE_TAG}');
    expect(dockerJob).toContain('- inspect_github_release');
    expect(publishJob).toContain('- inspect_github_release');
    expect(publishJob).toContain("if: needs.inspect_github_release.outputs.publish == 'true'");
    expect(workflow.indexOf('  inspect_github_release:')).toBeLessThan(
      workflow.indexOf('  build_and_push_docker:')
    );
    expect(inspectJob).toContain('overwrite_files: false');
  });

  it('uploads every new Release as a draft and publishes only after verification', () => {
    const workflow = readWorkflow('release.yml');
    const inspectJob = jobBlock(workflow, 'inspect_github_release');
    const publishJob = jobBlock(workflow, 'publish_github_release');

    expect(inspectJob).toContain('contents: write');
    expect(inspectJob).toContain('verification_mode=draft');
    expect(inspectJob).toContain('draft: true');
    expect(inspectJob).toContain('Resolve prepared GitHub Release id');
    expect(inspectJob).toContain('release_id: ${{ steps.prepared_release.outputs.release_id }}');
    expect(inspectJob).toContain('Verify prepared draft Release');
    expect(inspectJob).toContain('/releases/${RELEASE_ID}');
    expect(publishJob).toContain('Publish verified draft GitHub Release');
    expect(publishJob).toContain(
      "if: needs.inspect_github_release.outputs.publish == 'true' && needs.inspect_github_release.outputs.finalize == 'true'"
    );
    expect(publishJob).toContain('--request PATCH');
    expect(publishJob).toContain(
      'RELEASE_ID: ${{ needs.inspect_github_release.outputs.release_id }}'
    );
    expect(publishJob).toContain(
      '"${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/releases/${RELEASE_ID}"'
    );
    expect(publishJob).not.toContain('/releases/tags/${RELEASE_TAG}');
    expect(publishJob).toContain('draft: false');
    expect(publishJob).toContain(
      'Verified draft GitHub Release published after all assets were uploaded.'
    );
    expect(inspectJob).toContain('echo "state=${verification_mode}"');
    expect(inspectJob).toContain('echo "state=missing"');
  });

  it('prevents automatic Telegram delivery on workflow reruns', () => {
    const workflow = readWorkflow('release.yml');
    const notifyJob = jobBlock(workflow, 'notify_telegram');

    expect(notifyJob).toContain('github.run_attempt == 1');
    expect(notifyJob).toContain('run: bash bin/release/send-telegram-release.sh');
    expect(telegramScript).not.toContain('--retry');
    expect(telegramScript).not.toContain('--retry-all-errors');
  });

  it('preserves false-valued GitHub API booleans during release recovery', () => {
    const workflow = readWorkflow('release-publish-recovery.yml');
    const booleanFilter = 'if type == "boolean" then tostring else empty end';

    expect(workflow).toContain(`.expired | ${booleanFilter}`);
    expect(workflow.match(new RegExp(`\\.draft \\| ${booleanFilter}`, 'g'))).toHaveLength(2);
    expect(workflow).not.toMatch(/\.(?:expired|draft)\s*\/\/\s*empty/);
  });

  it('allows release recovery to revalidate its prepared draft before publishing images', () => {
    const workflow = readWorkflow('release-publish-recovery.yml');
    const dockerJob = jobBlock(workflow, 'build_and_push_docker');
    const stepsOffset = dockerJob.indexOf('\n    steps:');
    const jobConfiguration = dockerJob.slice(0, stepsOffset);

    expect(jobConfiguration).toContain('contents: write');
    expect(jobConfiguration).toContain('packages: write');
    expect(dockerJob).toContain(
      'name: Revalidate prepared GitHub Release before registry mutation'
    );
    expect(dockerJob).toContain(
      '"${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/releases/${RELEASE_ID}"'
    );
  });

  it('provides a validated explicit Telegram recovery workflow', () => {
    const workflow = readWorkflow('release-telegram-recovery.yml');
    const notifyJob = jobBlock(workflow, 'notify');
    const stepsOffset = notifyJob.indexOf('\n    steps:');
    const jobConfiguration = notifyJob.slice(0, stepsOffset);
    const deliveryStep = notifyJob.slice(notifyJob.indexOf('- name: Send Telegram'));

    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain('confirm_resend:');
    expect(workflow).toContain('type: boolean');
    expect(notifyJob).toContain('refs/heads/main');
    expect(notifyJob).toContain('name: Validate tagged release provenance');
    expect(notifyJob).not.toContain('git checkout --detach');
    expect(notifyJob).toContain('git merge-base --is-ancestor "${RELEASE_SHA}" origin/main');
    expect(notifyJob).toContain('git merge-base --is-ancestor "${release_dev_sha}" origin/dev');
    expect(notifyJob).toContain('--main-ref "${RELEASE_SHA}"');
    expect(notifyJob).toContain('--dev-ref "${release_dev_sha}"');
    expect(notifyJob).toContain('git show "${release_sha}:docs/release-posts/');
    expect(notifyJob).toContain('--mode metadata');
    expect(jobConfiguration).not.toContain('TELEGRAM_BOT_TOKEN');
    expect(jobConfiguration).not.toContain('TELEGRAM_CHAT_ID');
    expect(deliveryStep).toContain("TELEGRAM_STRICT: 'true'");
    expect(deliveryStep).toContain(
      'RELEASE_POST_PATH: ${{ steps.release_source.outputs.release_post }}'
    );
    expect(deliveryStep).toContain('run: bash bin/release/send-telegram-release.sh');
  });

  it('keeps GitHub Actions dependency updates on the integration branch', () => {
    expect(dependabotConfig).toContain('package-ecosystem: github-actions');
    expect(dependabotConfig).toContain('target-branch: dev');
    expect(dependabotConfig).toContain('interval: weekly');
  });

  it('keeps update-index-publish.yml reusable-only and enforces protected recovery source refs', () => {
    const publishText = readWorkflow('update-index-publish.yml');
    const publishParsed = parse(publishText);

    expect(publishParsed.on).not.toHaveProperty('workflow_dispatch');
    expect(publishParsed.on).toHaveProperty('workflow_call');
    expect(publishParsed.concurrency).toBeUndefined();
    expect(publishParsed.on.workflow_call.inputs.maintenance).toMatchObject({
      type: 'boolean',
      default: false,
    });
    expect(publishParsed.on.workflow_call.inputs.dry_run).toMatchObject({
      type: 'boolean',
      default: false,
    });

    const publishJob = jobBlock(publishText, 'publish');
    expect(publishJob).toContain('MAINTENANCE_MODE: ${{ inputs.maintenance }}');
    expect(publishJob).toContain('DRY_RUN: ${{ inputs.dry_run }}');
    expect(publishJob).toContain('publish_args+=(--maintenance)');
    expect(publishJob).toContain('publish_args+=(--dry-run)');
    expect(publishJob).toContain('node bin/release/publish-update-index.mjs');

    const recoveryText = readWorkflow('update-index-recovery.yml');
    const recoveryParsed = parse(recoveryText);
    expect(recoveryParsed.concurrency).toEqual({
      group: 'release-publish',
      'cancel-in-progress': false,
    });
    expect(recoveryParsed.on.workflow_dispatch.inputs.maintenance).toMatchObject({
      type: 'boolean',
      default: false,
    });
    expect(recoveryParsed.on.workflow_dispatch.inputs.dry_run).toMatchObject({
      type: 'boolean',
      default: false,
    });
    expect(recoveryParsed.jobs.reconcile.needs).toBe('validate_source');
    expect(recoveryParsed.jobs.reconcile.uses).toBe('./.github/workflows/update-index-publish.yml');
    expect(recoveryParsed.jobs.reconcile.with).toMatchObject({
      maintenance: '${{ inputs.maintenance }}',
      dry_run: '${{ inputs.dry_run }}',
    });

    const validateJob = jobBlock(recoveryText, 'validate_source');
    expect(validateJob).toContain('refs/heads/maint/1.14');
    expect(validateJob).toContain('refs/heads/main');
    expect(validateJob).toContain('exit 1');
  });

  it('wires maint/1.14 protected maintenance source in release.yml', () => {
    const workflowText = readWorkflow('release.yml');
    const preflightJob = jobBlock(workflowText, 'preflight');
    const releaseGateJob = jobBlock(workflowText, 'release_gate');
    const inspectJob = jobBlock(workflowText, 'inspect_github_release');
    const dockerJob = jobBlock(workflowText, 'build_and_push_docker');
    const publishReleaseJob = jobBlock(workflowText, 'publish_github_release');
    const publishIndexJob = jobBlock(workflowText, 'publish_update_index');

    expect(preflightJob).toContain('git ls-remote --exit-code --heads origin maint/1.14');
    expect(preflightJob).not.toContain('+refs/heads/maint/1.14:refs/remotes/origin/maint/1.14 || true');
    expect(preflightJob).toContain('elif [ "${ls_remote_status}" -eq 2 ]; then');
    expect(preflightJob).toContain('git update-ref -d refs/remotes/origin/maint/1.14');
    expect(preflightJob).not.toContain('git update-ref -d refs/remotes/origin/maint/1.14 || true');
    expect(preflightJob).toContain(
      'MAINT_REF_PRESENT: ${{ steps.fetch_refs.outputs.maint_ref_present }}'
    );
    expect(preflightJob).toContain('if [ "${MAINT_REF_PRESENT}" = "true" ]; then');
    expect(preflightJob).toContain(
      'git rev-parse --verify refs/remotes/origin/maint/1.14^{commit} >/dev/null'
    );
    expect(preflightJob).toContain('maint_ref_present=false');
    expect(preflightJob).toContain(
      'if [ "${EVENT_REF}" = "refs/heads/maint/1.14" ] && [ "${maint_ref_present}" != "true" ]; then'
    );
    expect(preflightJob).toContain('refs/heads/maint/1.14');
    expect(preflightJob).toContain('--maintenance-ref origin/maint/1.14');
    expect(preflightJob).toContain('--main-ref origin/main --dev-ref origin/dev');
    expect(releaseGateJob).toContain(
      "EXPECTED_BRANCH: ${{ needs.preflight.outputs.maintenance == 'true' && 'maint/1.14' || 'main' }}"
    );
    expect(inspectJob).toContain('EXPECTED_MAINTENANCE: ${{ needs.preflight.outputs.maintenance }}');
    expect(inspectJob).toContain('--maintenance "${EXPECTED_MAINTENANCE}"');
    expect(inspectJob).toContain("make_latest: 'false'");
    expect(dockerJob).toContain("needs.preflight.outputs.maintenance != 'true'");
    expect(publishReleaseJob).toContain('EXPECTED_MAINTENANCE: ${{ needs.preflight.outputs.maintenance }}');
    expect(publishReleaseJob).toContain('--maintenance "${EXPECTED_MAINTENANCE}"');
    expect(publishIndexJob).toContain(
      "maintenance: ${{ needs.preflight.outputs.maintenance == 'true' }}"
    );
  });

  it('enforces explicit historical tag attribution across main and maint/1.14 in release.yml', () => {
    const workflow = parse(readWorkflow('release.yml'));
    const resolveStep = workflow.jobs.preflight.steps.find(
      (step) => step.name === 'Resolve release context'
    );
    expect(resolveStep?.run).toBeDefined();

    const repository = mkdtempSync(path.join(tmpdir(), 'cpamp-release-context-'));
    const git = (args) =>
      execFileSync('git', args, {
        cwd: repository,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();

    try {
      git(['init', '--quiet', '--initial-branch=main']);
      git(['config', 'user.name', 'CI Test']);
      git(['config', 'user.email', 'ci-test@example.invalid']);
      git(['config', 'commit.gpgsign', 'false']);

      writeFileSync(path.join(repository, 'version.txt'), 'v1.14.11\n');
      git(['add', 'version.txt']);
      git(['commit', '--quiet', '-m', 'pre-fork']);
      const preForkSha = git(['rev-parse', 'HEAD']);

      writeFileSync(path.join(repository, 'version.txt'), 'v1.14.12\n');
      git(['add', 'version.txt']);
      git(['commit', '--quiet', '-m', 'fork-point']);
      const forkSha = git(['rev-parse', 'HEAD']);
      git(['update-ref', 'refs/remotes/origin/main', forkSha]);
      git(['update-ref', 'refs/remotes/origin/maint/1.14', forkSha]);

      const runContextStep = (extraEnv) => {
        const outputFile = path.join(repository, 'github-output.txt');
        writeFileSync(outputFile, '');
        const result = spawnSync('bash', ['-c', resolveStep.run], {
          cwd: repository,
          env: {
            ...process.env,
            GITHUB_OUTPUT: outputFile,
            INPUT_VERSION: '',
            INPUT_MODE: '',
            MAINT_REF_PRESENT: 'true',
            ...extraEnv,
          },
          encoding: 'utf8',
        });
        const outputs = Object.fromEntries(
          readFileSync(outputFile, 'utf8')
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
              const separator = line.indexOf('=');
              return [line.slice(0, separator), line.slice(separator + 1)];
            })
        );
        return { result, outputs };
      };

      // Copy repo bin/release into temp repo so Resolve release context can import validate-release.mjs
      const binReleaseDir = path.join(repository, 'bin', 'release');
      execFileSync('mkdir', ['-p', binReleaseDir]);
      for (const file of ['validate-release.mjs', 'generate-release-info.mjs', 'update-contract.mjs']) {
        writeFileSync(
          path.join(binReleaseDir, file),
          readFileSync(path.join(repoRoot, 'bin', 'release', file), 'utf8')
        );
      }

      // 1. Same-SHA fork-point (origin/main == origin/maint/1.14 == forkSha): main owns it.
      const sameShaTag = runContextStep({
        EVENT_NAME: 'push',
        EVENT_REF: 'refs/tags/v1.14.12',
        EVENT_REF_NAME: 'v1.14.12',
        RELEASE_SHA: forkSha,
      });
      expect(sameShaTag.result.status).toBe(0);
      expect(sameShaTag.outputs.maintenance).toBe('false');
      expect(sameShaTag.outputs.prerelease).toBe('false');

      // Diverge main (v2) and maint/1.14 (v1.14.13).
      writeFileSync(path.join(repository, 'version.txt'), 'v2.0.0\n');
      git(['add', 'version.txt']);
      git(['commit', '--quiet', '-m', 'main-v2']);
      const mainV2Sha = git(['rev-parse', 'HEAD']);
      git(['update-ref', 'refs/remotes/origin/main', mainV2Sha]);

      git(['checkout', '--quiet', '-b', 'maint/1.14', forkSha]);
      writeFileSync(path.join(repository, 'version.txt'), 'v1.14.13\n');
      git(['add', 'version.txt']);
      git(['commit', '--quiet', '-m', 'maint-13']);
      const maint13Sha = git(['rev-parse', 'HEAD']);
      git(['update-ref', 'refs/remotes/origin/maint/1.14', maint13Sha]);

      // 2. Strictly post-fork maint/1.14 tag -> maintenance=true.
      const postForkMaintTag = runContextStep({
        EVENT_NAME: 'push',
        EVENT_REF: 'refs/tags/v1.14.13',
        EVENT_REF_NAME: 'v1.14.13',
        RELEASE_SHA: maint13Sha,
      });
      expect(postForkMaintTag.result.status).toBe(0);
      expect(postForkMaintTag.outputs.maintenance).toBe('true');

      // 3. Post-fork main tag -> maintenance=false.
      const postForkMainTag = runContextStep({
        EVENT_NAME: 'push',
        EVENT_REF: 'refs/tags/v2.0.0',
        EVENT_REF_NAME: 'v2.0.0',
        RELEASE_SHA: mainV2Sha,
      });
      expect(postForkMainTag.result.status).toBe(0);
      expect(postForkMainTag.outputs.maintenance).toBe('false');

      // 4. Pre-fork and fork-point historical tags after main advanced -> fail closed, never maintenance=true.
      for (const [histTag, histSha] of [
        ['v1.14.11', preForkSha],
        ['v1.14.12', forkSha],
      ]) {
        const histResult = runContextStep({
          EVENT_NAME: 'push',
          EVENT_REF: `refs/tags/${histTag}`,
          EVENT_REF_NAME: histTag,
          RELEASE_SHA: histSha,
        });
        expect(histResult.result.status).not.toBe(0);
        expect(histResult.result.stderr).toContain('pre-fork or fork-point commit on origin/main');
        expect(histResult.outputs.maintenance).toBeUndefined();
      }

      // 5. workflow_dispatch branch attribution and rejection.
      const dispatchMaint = runContextStep({
        EVENT_NAME: 'workflow_dispatch',
        EVENT_REF: 'refs/heads/maint/1.14',
        EVENT_REF_NAME: 'maint/1.14',
        RELEASE_SHA: maint13Sha,
        INPUT_VERSION: 'v1.14.13',
        INPUT_MODE: 'dry-run',
      });
      expect(dispatchMaint.result.status).toBe(0);
      expect(dispatchMaint.outputs.maintenance).toBe('true');

      const dispatchMain = runContextStep({
        EVENT_NAME: 'workflow_dispatch',
        EVENT_REF: 'refs/heads/main',
        EVENT_REF_NAME: 'main',
        RELEASE_SHA: mainV2Sha,
        INPUT_VERSION: 'v2.0.0',
        INPUT_MODE: 'dry-run',
      });
      expect(dispatchMain.result.status).toBe(0);
      expect(dispatchMain.outputs.maintenance).toBe('false');

      const dispatchDev = runContextStep({
        EVENT_NAME: 'workflow_dispatch',
        EVENT_REF: 'refs/heads/dev',
        EVENT_REF_NAME: 'dev',
        RELEASE_SHA: mainV2Sha,
        INPUT_VERSION: 'v2.0.0',
        INPUT_MODE: 'dry-run',
      });
      expect(dispatchDev.result.status).not.toBe(0);
      expect(dispatchDev.result.stderr).toContain('must run from main or maint/1.14');

      // 6. Corrupt or missing origin/maint/1.14 tracking ref when MAINT_REF_PRESENT=true fails closed.
      git(['update-ref', '-d', 'refs/remotes/origin/maint/1.14']);
      const missingMaintRefResult = runContextStep({
        EVENT_NAME: 'push',
        EVENT_REF: 'refs/tags/v1.14.13',
        EVENT_REF_NAME: 'v1.14.13',
        RELEASE_SHA: maint13Sha,
        MAINT_REF_PRESENT: 'true',
      });
      expect(missingMaintRefResult.result.status).not.toBe(0);
      expect(missingMaintRefResult.outputs.maintenance).toBeUndefined();
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  it('supports fail-closed v1.14.z maintenance recovery in release-publish-recovery.yml', () => {
    const recoveryText = readWorkflow('release-publish-recovery.yml');
    const recoveryParsed = parse(recoveryText);
    const prepareJob = jobBlock(recoveryText, 'prepare_release');
    const dockerJob = jobBlock(recoveryText, 'build_and_push_docker');
    const publishReleaseJob = jobBlock(recoveryText, 'publish_github_release');
    const publishIndexJob = jobBlock(recoveryText, 'publish_update_index');

    // Job outputs and index wiring.
    expect(recoveryParsed.jobs.prepare_release.outputs.maintenance).toBe(
      '${{ steps.source.outputs.maintenance }}'
    );
    expect(recoveryParsed.jobs.publish_update_index.needs).toEqual([
      'prepare_release',
      'publish_github_release',
    ]);
    expect(recoveryParsed.jobs.publish_update_index.uses).toBe(
      './.github/workflows/update-index-publish.yml'
    );
    expect(recoveryParsed.jobs.publish_update_index.with).toMatchObject({
      maintenance: '${{ needs.prepare_release.outputs.maintenance == \'true\' }}',
    });

    // Fail-closed maint/1.14 ls-remote and active source immutability checks across all recovery jobs.
    for (const jobText of [prepareJob, dockerJob, publishReleaseJob]) {
      expect(jobText).toContain('git ls-remote --exit-code --heads origin maint/1.14');
      expect(jobText).not.toContain('+refs/heads/maint/1.14:refs/remotes/origin/maint/1.14 || true');
      expect(jobText).toContain('git update-ref -d refs/remotes/origin/maint/1.14');
      expect(jobText).not.toContain('git update-ref -d refs/remotes/origin/maint/1.14 || true');
      expect(jobText).toContain('${source_ref}^{commit}');
      expect(jobText).toContain(
        'if [ "${current_source_sha}" != "${GITHUB_SHA}" ] || [ "${current_source_sha}" != "${DISPATCH_SHA}" ]; then'
      );
    }

    // Maintenance vs mainline validation, diffing, and failed-run branch binding.
    expect(prepareJob).toContain('refs/heads/main');
    expect(prepareJob).toContain('refs/heads/maint/1.14');
    expect(prepareJob).toContain('^v1\\.14\\.(0|[1-9][0-9]*)$');
    expect(prepareJob).toContain('git diff --quiet "${release_sha}" origin/maint/1.14 -- "${release_path}"');
    expect(prepareJob).toContain('--maintenance-ref origin/maint/1.14');
    expect(prepareJob).toContain('--main-ref "${release_sha}"');
    expect(prepareJob).toContain('--dev-ref "${release_dev_sha}"');
    expect(prepareJob).toContain('expected_branch=main');
    expect(prepareJob).toContain('expected_branch=maint/1.14');
    expect(prepareJob).toContain('[ "${run_head_branch}" = "${expected_branch}" ]');
    expect(prepareJob).toContain('pre-fork or fork-point releases must recover from main');
    expect(prepareJob).toContain("make_latest: 'false'");
    expect(prepareJob).toContain('--maintenance "${EXPECTED_MAINTENANCE}"');

    // Docker isolation: no :latest / :slim / :full and no DockerHub overview overwrite in maintenance.
    expect(dockerJob).toContain('flavor: |\n            latest=false');
    expect(dockerJob).not.toContain(':slim');
    expect(dockerJob).not.toContain(':full');
    expect(dockerJob).toContain("needs.prepare_release.outputs.maintenance != 'true'");

    // Final GitHub Release verification and publish_update_index wiring.
    expect(publishReleaseJob).toContain('make_latest: "false"');
    expect(publishReleaseJob).toContain('--maintenance "${EXPECTED_MAINTENANCE}"');
    expect(publishIndexJob).toContain(
      "maintenance: ${{ needs.prepare_release.outputs.maintenance == 'true' }}"
    );

    // Execute the actual authorization guard step against valid and invalid dispatch inputs.
    const authStep = recoveryParsed.jobs.prepare_release.steps[0];
    const runAuthStep = (extraEnv) =>
      spawnSync('bash', ['-c', authStep.run], {
        env: {
          ...process.env,
          CONFIRM_PUBLISH: 'true',
          FAILED_RUN_ID: '12345',
          ARTIFACT_ID: '67890',
          ...extraEnv,
        },
        encoding: 'utf8',
      });

    expect(
      runAuthStep({ EVENT_REF: 'refs/heads/main', RELEASE_TAG: 'v2.0.0-rc.1' }).status
    ).toBe(0);
    expect(
      runAuthStep({ EVENT_REF: 'refs/heads/maint/1.14', RELEASE_TAG: 'v1.14.13' }).status
    ).toBe(0);

    for (const [badRef, badTag, expectedStderr] of [
      ['refs/heads/dev', 'v1.14.13', 'must be dispatched from main or maint/1.14'],
      ['refs/heads/release/v1.14.13', 'v1.14.13', 'must be dispatched from main or maint/1.14'],
      ['refs/heads/maint/1.14', 'v1.15.0', 'canonical stable v1.14.z tags'],
      ['refs/heads/maint/1.14', 'v2.0.0', 'canonical stable v1.14.z tags'],
      ['refs/heads/maint/1.14', 'v1.14.13-rc.1', 'canonical stable v1.14.z tags'],
    ]) {
      const result = runAuthStep({ EVENT_REF: badRef, RELEASE_TAG: badTag });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(expectedStderr);
    }
  });

  it('wires fail-closed /releases/latest verification across all 7 non-draft maintenance release checks', () => {
    const releaseWorkflow = parse(readWorkflow('release.yml'));
    const recoveryWorkflow = parse(readWorkflow('release-publish-recovery.yml'));

    const findStep = (workflow, jobName, stepName) => {
      const step = workflow.jobs[jobName]?.steps?.find((candidate) => candidate.name === stepName);
      expect(step, `Missing step ${jobName} -> ${stepName}`).toBeDefined();
      return step;
    };

    const nonDraftChecks = [
      {
        label: 'release.yml inspect_github_release -> Resolve GitHub Release state',
        step: findStep(releaseWorkflow, 'inspect_github_release', 'Resolve GitHub Release state'),
        expectedGuard: '[ "${EXPECTED_MAINTENANCE}" = "true" ] && [ "${verification_mode}" = "artifact" ]',
      },
      {
        label: 'release.yml inspect_github_release -> Verify completed mutable Release upload',
        step: findStep(
          releaseWorkflow,
          'inspect_github_release',
          'Verify completed mutable Release upload'
        ),
        expectedGuard: '[ "${EXPECTED_MAINTENANCE}" = "true" ]',
      },
      {
        label: 'release.yml publish_github_release -> Publish verified draft GitHub Release',
        step: findStep(
          releaseWorkflow,
          'publish_github_release',
          'Publish verified draft GitHub Release'
        ),
        expectedGuard: '[ "${EXPECTED_MAINTENANCE}" = "true" ]',
        afterSubstring: '--request PATCH',
      },
      {
        label: 'release.yml publish_github_release -> Verify existing published GitHub Release',
        step: findStep(
          releaseWorkflow,
          'publish_github_release',
          'Verify existing published GitHub Release'
        ),
        expectedGuard: '[ "${EXPECTED_MAINTENANCE}" = "true" ]',
      },
      {
        label: 'release-publish-recovery.yml prepare_release -> Resolve existing GitHub Release state',
        step: findStep(recoveryWorkflow, 'prepare_release', 'Resolve existing GitHub Release state'),
        expectedGuard: '[ "${EXPECTED_MAINTENANCE}" = "true" ] && [ "${verification_mode}" = "artifact" ]',
      },
      {
        label: 'release-publish-recovery.yml prepare_release -> Verify prepared GitHub Release state',
        step: findStep(recoveryWorkflow, 'prepare_release', 'Verify prepared GitHub Release state'),
        expectedGuard: '[ "${EXPECTED_MAINTENANCE}" = "true" ] && [ "${verification_mode}" = "artifact" ]',
      },
      {
        label:
          'release-publish-recovery.yml publish_github_release -> Verify final GitHub Release and exact asset digests',
        step: findStep(
          recoveryWorkflow,
          'publish_github_release',
          'Verify final GitHub Release and exact asset digests'
        ),
        expectedGuard: '[ "${EXPECTED_MAINTENANCE}" = "true" ]',
      },
    ];

    for (const { label, step, expectedGuard, afterSubstring } of nonDraftChecks) {
      expect(step.env?.GITHUB_TOKEN, `${label} GITHUB_TOKEN`).toBe('${{ secrets.GITHUB_TOKEN }}');
      expect(step.env?.GITHUB_API_URL, `${label} GITHUB_API_URL`).toBe('${{ github.api_url }}');
      expect(step.env?.GITHUB_REPOSITORY, `${label} GITHUB_REPOSITORY`).toBe(
        '${{ github.repository }}'
      );
      expect(step.run, `${label} guard`).toContain(expectedGuard);
      expect(step.run, `${label} /releases/latest`).toContain(
        '"${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/releases/latest"'
      );
      expect(step.run, `${label} --latest-release-json`).toContain(
        'verify_args+=(--latest-release-json "${latest_release_json}")'
      );
      expect(step.run, `${label} --allow-no-latest-release`).toContain(
        'verify_args+=(--allow-no-latest-release)'
      );
      expect(step.run, `${label} fail closed`).toMatch(/\*\)\s*\n\s*echo "GitHub Latest Release lookup failed with HTTP \$\{latest_code\}\." >&2\s*\n\s*exit 1/);
      if (afterSubstring) {
        const patchOffset = step.run.indexOf(afterSubstring);
        const latestOffset = step.run.indexOf('/releases/latest');
        expect(patchOffset, `${label} missing ${afterSubstring}`).toBeGreaterThanOrEqual(0);
        expect(latestOffset, `${label} /releases/latest must run post-PATCH`).toBeGreaterThan(
          patchOffset
        );
      }
    }

    // Execute the actual "Verify existing published GitHub Release" step against mock curl responses.
    const verifyExistingStep = nonDraftChecks[3].step;
    const workDir = mkdtempSync(path.join(tmpdir(), 'cpamp-latest-step-'));
    try {
      const binReleaseDir = path.join(workDir, 'bin', 'release');
      mkdirSync(binReleaseDir, { recursive: true });
      for (const file of readdirSync(path.join(repoRoot, 'bin', 'release'))) {
        if (file.endsWith('.mjs')) {
          writeFileSync(
            path.join(binReleaseDir, file),
            readFileSync(path.join(repoRoot, 'bin', 'release', file), 'utf8')
          );
        }
      }
      const mockBinDir = path.join(workDir, 'mock-bin');
      const runnerTemp = path.join(workDir, 'runner-temp');
      const distReleaseDir = path.join(workDir, 'dist', 'release');
      const nativeDir = path.join(distReleaseDir, 'native');
      mkdirSync(mockBinDir, { recursive: true });
      mkdirSync(runnerTemp, { recursive: true });
      mkdirSync(nativeDir, { recursive: true });

      const createPayload = (tag) => {
        for (const entry of readdirSync(distReleaseDir)) {
          rmSync(path.join(distReleaseDir, entry), { recursive: true, force: true });
        }
        mkdirSync(nativeDir, { recursive: true });
        for (const assetName of expectedReleaseAssetNames(tag)) {
          const targetPath = ['management.html', 'release-info.json'].includes(assetName)
            ? path.join(distReleaseDir, assetName)
            : path.join(nativeDir, assetName);
          if (assetName === 'release-info.json') {
            const info = generateReleaseInfo(
              tag,
              'a'.repeat(40),
              `<!-- cpamp-update\n${JSON.stringify({
                summary: { zh: '更新', en: 'Update' },
                update: {
                  breaking: false,
                  migration_required: false,
                  minimum_direct_upgrade_version: null,
                  upgrade_guide_url: `https://github.com/seakee/CPA-Manager-Plus/releases/tag/${tag}`,
                },
                compatibility: { minimum_cpa_version: null },
              })}\n-->`
            );
            writeFileSync(targetPath, JSON.stringify(info));
          } else {
            writeFileSync(targetPath, `${assetName}\n`);
          }
        }
        writeFileSync(path.join(distReleaseDir, 'release-notes.md'), '# Release\n');
        return buildExpectedReleaseAssets(distReleaseDir, tag).map(({ name, size, digest }) => ({
          name,
          size,
          digest,
          state: 'uploaded',
        }));
      };

      const mockCurlPath = path.join(mockBinDir, 'curl');
      writeFileSync(
        mockCurlPath,
        `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
let outputPath = '';
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--output') outputPath = args[i + 1];
}
const url = args[args.length - 1] || '';
if (process.env.MOCK_CURL_LOG) appendFileSync(process.env.MOCK_CURL_LOG, url + '\\n');
if (url.endsWith('/releases/latest')) {
  const exitCode = Number(process.env.MOCK_LATEST_CURL_EXIT || '0');
  if (exitCode !== 0) process.exit(exitCode);
  writeFileSync(outputPath, process.env.MOCK_LATEST_BODY || '');
  process.stdout.write(process.env.MOCK_LATEST_STATUS || '200');
} else {
  writeFileSync(outputPath, process.env.MOCK_RELEASE_BODY || '');
  process.stdout.write('200');
}
`
      );
      chmodSync(mockCurlPath, 0o755);

      const maintTag = 'v1.14.13';
      const maintAssets = createPayload(maintTag);
      const maintRelease = {
        id: 11413,
        tag_name: maintTag,
        draft: false,
        prerelease: false,
        immutable: true,
        published_at: '2026-08-12T00:00:00Z',
        body: '# Release\n',
        assets: maintAssets,
      };

      const runStep = (extraEnv) => {
        const curlLog = path.join(workDir, 'curl.log');
        writeFileSync(curlLog, '');
        const result = spawnSync('bash', ['-c', verifyExistingStep.run], {
          cwd: workDir,
          env: {
            ...process.env,
            PATH: `${mockBinDir}:${process.env.PATH}`,
            RUNNER_TEMP: runnerTemp,
            GITHUB_TOKEN: 'test-token',
            GITHUB_API_URL: 'https://api.github.example',
            GITHUB_REPOSITORY: 'cpamp-hq/cpamp',
            RELEASE_TAG: maintTag,
            RELEASE_ID: '11413',
            EXPECTED_PRERELEASE: 'false',
            EXPECTED_MAINTENANCE: 'true',
            MOCK_CURL_LOG: curlLog,
            MOCK_RELEASE_BODY: JSON.stringify(maintRelease),
            ...extraEnv,
          },
          encoding: 'utf8',
        });
        return { result, urls: readFileSync(curlLog, 'utf8').trim().split('\n').filter(Boolean) };
      };

      // 1. Valid non-matching Latest release (HTTP 200) -> pass
      const valid200 = runStep({
        MOCK_LATEST_STATUS: '200',
        MOCK_LATEST_BODY: JSON.stringify({ id: 20000, tag_name: 'v2.0.0' }),
      });
      expect(valid200.result.status, valid200.result.stderr).toBe(0);
      expect(valid200.result.stdout).toContain('v1.14.13 has 9/9 checked assets');
      expect(valid200.urls).toContain('https://api.github.example/repos/cpamp-hq/cpamp/releases/latest');

      // 2. Observed HTTP 404 -> passes via --allow-no-latest-release
      const valid404 = runStep({
        MOCK_LATEST_STATUS: '404',
        MOCK_LATEST_BODY: JSON.stringify({ message: 'Not Found' }),
      });
      expect(valid404.result.status, valid404.result.stderr).toBe(0);
      expect(valid404.result.stdout).toContain('v1.14.13 has 9/9 checked assets');

      // 3. Matching maintenance release or malformed error payload on HTTP 200 -> fail closed
      for (const badBody of [
        JSON.stringify({ id: 20000, tag_name: maintTag }),
        JSON.stringify({ id: 11413, tag_name: 'v2.0.0' }),
        JSON.stringify({ message: 'API rate limit exceeded' }),
        '{}',
      ]) {
        const failed = runStep({ MOCK_LATEST_STATUS: '200', MOCK_LATEST_BODY: badBody });
        expect(failed.result.status).not.toBe(0);
      }

      // 4. Non-200/404 HTTP status (403, 500, 502) and curl network failure -> fail closed
      for (const badStatus of ['403', '500', '502']) {
        const failed = runStep({
          MOCK_LATEST_STATUS: badStatus,
          MOCK_LATEST_BODY: JSON.stringify({ message: 'error' }),
        });
        expect(failed.result.status).not.toBe(0);
        expect(failed.result.stderr).toContain(`HTTP ${badStatus}`);
      }
      const networkFail = runStep({ MOCK_LATEST_CURL_EXIT: '7' });
      expect(networkFail.result.status).not.toBe(0);

      // 5. Mainline release (EXPECTED_MAINTENANCE=false) skips /releases/latest lookup
      const mainlineTag = 'v2.0.0';
      const mainlineAssets = createPayload(mainlineTag);
      const mainlineRelease = {
        ...maintRelease,
        id: 20000,
        tag_name: mainlineTag,
        assets: mainlineAssets,
      };
      const mainlineRun = runStep({
        RELEASE_TAG: mainlineTag,
        RELEASE_ID: '20000',
        EXPECTED_MAINTENANCE: 'false',
        MOCK_RELEASE_BODY: JSON.stringify(mainlineRelease),
      });
      expect(mainlineRun.result.status, mainlineRun.result.stderr).toBe(0);
      expect(mainlineRun.result.stdout).toContain('v2.0.0 has 9/9 checked assets');
      expect(mainlineRun.urls).not.toContain(
        'https://api.github.example/repos/cpamp-hq/cpamp/releases/latest'
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
