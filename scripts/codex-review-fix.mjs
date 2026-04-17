#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";

const ROOT_DIR = process.cwd();
const LOOP_DIR = path.join(ROOT_DIR, ".ralph-loop");
const STATE_PATH = path.join(LOOP_DIR, "state.json");
const CONFIG_PATH = path.join(ROOT_DIR, "scripts", "codex-review-fix.config.json");
const SCHEMA_PATH = path.join(ROOT_DIR, "scripts", "codex-review-fix.schema.json");
const ACTIVE_ENV = "TABBER_RALPH_LOOP_ACTIVE";

if (process.env[ACTIVE_ENV] === "1") {
  console.error("Refusing to start the review/fix loop recursively while another loop is active.");
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    "base-ref": { type: "string" },
    "pr-base": { type: "string" },
    "max-iterations": { type: "string" },
    "model": { type: "string" },
    "create-pr": { type: "boolean", default: true },
    "once": { type: "boolean", default: false },
  },
});

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
const currentBranch = git(["branch", "--show-current"]);
const repo = ghJson(["repo", "view", "--json", "nameWithOwner,defaultBranchRef"]);
const repoName = repo.nameWithOwner;
const reviewBaseRef = values["base-ref"] ?? config.reviewBaseRef ?? `origin/${repo.defaultBranchRef.name}`;
const prBaseRef = values["pr-base"] ?? config.prBaseRef ?? repo.defaultBranchRef.name;
const maxIterations = values.once
  ? 1
  : Number.parseInt(values["max-iterations"] ?? String(config.maxIterations ?? 10), 10);
const checks = Array.isArray(config.checks) ? config.checks : [];
const model = values.model ?? null;

if (!Number.isFinite(maxIterations) || maxIterations < 1) {
  throw new Error(`Invalid max iteration count: ${values["max-iterations"] ?? config.maxIterations}`);
}

ensureCleanWorktree();
ensureCodexVersion();
ensureLoopDir();

const pr = ensurePullRequest({
  branch: currentBranch,
  base: prBaseRef,
  create: values["create-pr"],
});

const state = loadState({
  branch: currentBranch,
  reviewBaseRef,
  prBaseRef,
  prNumber: pr.number,
  prUrl: pr.url,
  repoName,
});

let iteration = state.nextIteration;
const stopAfterIteration = state.nextIteration + maxIterations;

while (iteration < stopAfterIteration) {
  const headBeforeReview = git(["rev-parse", "HEAD"]);
  console.log(`\n== Ralph loop iteration ${iteration} on ${currentBranch} ==`);
  console.log(`Review base: ${reviewBaseRef}`);

  const reviewOutputPath = path.join(LOOP_DIR, `iteration-${iteration}-review.json`);
  const findings = runReview({
    iteration,
    baseRef: reviewBaseRef,
    outputPath: reviewOutputPath,
    model,
  });

  const signatures = findings.findings.map(signatureForFinding);
  const hasRepeatedSet =
    signatures.length > 0 && signatures.every((signature) => (state.findingCounts[signature] ?? 0) >= 1);

  if (findings.findings.length === 0) {
    postLoopComment(pr.number, renderNoFindingsComment(iteration, headBeforeReview, findings.summary));
    state.nextIteration = iteration + 1;
    saveState(state);
    console.log("No actionable bugs found. Stopping.");
    break;
  }

  if (hasRepeatedSet) {
    postLoopComment(
      pr.number,
      renderStopComment(
        iteration,
        "Review returned only previously repeated findings; stopping to avoid thrashing.",
        findings
      )
    );
    throw new Error("Loop stopped because the same finding set repeated.");
  }

  for (const finding of findings.findings) {
    postLoopComment(pr.number, renderFindingComment(iteration, finding));
  }
  const nextFindingCounts = { ...state.findingCounts };
  for (const finding of findings.findings) {
    const signature = signatureForFinding(finding);
    nextFindingCounts[signature] = (nextFindingCounts[signature] ?? 0) + 1;
  }

  runFix({
    iteration,
    findingsPath: reviewOutputPath,
    model,
  });

  if (git(["rev-parse", "HEAD"]) !== headBeforeReview) {
    throw new Error("Branch HEAD changed unexpectedly during fix pass.");
  }

  if (gitStatusPorcelain().trim().length === 0) {
    postLoopComment(
      pr.number,
      renderStopComment(iteration, "Fix pass produced no diff; stopping for manual review.", findings)
    );
    throw new Error("Fix pass produced no changes.");
  }

  for (const command of checks) {
    runShell(command, { label: `check: ${command}` });
  }

  git(["add", "-A"]);
  const commitMessage = `ralph loop iteration ${iteration}: fix ${findings.findings.length} finding${findings.findings.length === 1 ? "" : "s"}`;
  git(["commit", "-m", commitMessage]);
  git(["push", "-u", "origin", currentBranch]);

  const headAfterCommit = git(["rev-parse", "HEAD"]);
  postLoopComment(pr.number, renderSuccessComment(iteration, headAfterCommit, findings));

  state.findingCounts = nextFindingCounts;
  state.nextIteration = iteration + 1;
  state.lastCommittedSha = headAfterCommit;
  saveState(state);
  ensureCleanWorktree();
  iteration += 1;
}

if (iteration >= stopAfterIteration) {
  postLoopComment(
    pr.number,
    [
      `<!-- ralph-loop:max-iterations stop=${stopAfterIteration - 1} -->`,
      `Ralph loop stopped after reaching the configured iteration cap of ${maxIterations}.`,
      "",
      `Last processed iteration: ${iteration - 1}`,
    ].join("\n")
  );
}

function ensureCodexVersion() {
  const version = runCapture("codex", ["--version"]).trim();
  if (!version.startsWith("codex-cli ")) {
    throw new Error(`Unexpected codex version output: ${version}`);
  }
}

function ensureLoopDir() {
  fs.mkdirSync(LOOP_DIR, { recursive: true });
}

function ensureCleanWorktree() {
  const status = gitStatusPorcelain();
  if (status.trim().length > 0) {
    throw new Error("Worktree must be clean before starting the review/fix loop.");
  }
}

function gitStatusPorcelain() {
  return git(["status", "--porcelain"]);
}

function ensurePullRequest({ branch, base, create }) {
  const existing = ghJson([
    "pr",
    "list",
    "--head",
    branch,
    "--state",
    "open",
    "--json",
    "number,url,baseRefName",
  ]);

  if (Array.isArray(existing) && existing.length > 0) {
    if (existing[0].baseRefName !== base) {
      throw new Error(
        `Existing PR for ${branch} targets ${existing[0].baseRefName}, expected ${base}`
      );
    }
    return existing[0];
  }

  if (!create) {
    throw new Error(`No open PR found for ${branch}`);
  }

  git(["push", "-u", "origin", branch]);

  const title = `[ralph] harden ${branch}`;
  const bodyPath = path.join(LOOP_DIR, "pr-body.md");
  fs.writeFileSync(
    bodyPath,
    [
      "## Why",
      "",
      "This PR runs an iterative Codex CLI review/fix loop on top of the current branch.",
      "",
      "## Loop behavior",
      "",
      "- review the full branch diff against the original base",
      "- post GitHub comments for every bug the reviewer finds",
      "- fix the findings in a fresh Codex CLI pass",
      "- run local verification outside the model",
      "- create one new commit per successful loop iteration",
      "- stop when review returns no actionable findings",
      "",
      "## Checks",
      "",
      ...checks.map((command) => `- \`${command}\``),
    ].join("\n")
  );

  const createdUrl = runCapture("gh", [
    "pr",
    "create",
    "--draft",
    "--base",
    base,
    "--head",
    branch,
    "--title",
    title,
    "--body-file",
    bodyPath,
  ]).trim();

  const created = ghJson([
    "pr",
    "view",
    createdUrl,
    "--json",
    "number,url,baseRefName",
  ]);

  if (created.baseRefName !== base) {
    throw new Error(`Created PR targets ${created.baseRefName}, expected ${base}`);
  }

  return created;
}

function loadState(defaults) {
  if (!fs.existsSync(STATE_PATH)) {
    const initial = {
      ...defaults,
      nextIteration: 1,
      lastCommittedSha: git(["rev-parse", "HEAD"]),
      findingCounts: {},
    };
    saveState(initial);
    return initial;
  }

  const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  if (state.branch !== defaults.branch) {
    throw new Error(`State file belongs to ${state.branch}, not ${defaults.branch}`);
  }
  if (
    state.repoName !== defaults.repoName ||
    state.reviewBaseRef !== defaults.reviewBaseRef ||
    state.prBaseRef !== defaults.prBaseRef
  ) {
    const reset = {
      ...defaults,
      nextIteration: 1,
      lastCommittedSha: git(["rev-parse", "HEAD"]),
      findingCounts: {},
    };
    saveState(reset);
    return reset;
  }
  return {
    ...state,
    ...defaults,
    nextIteration: state.nextIteration ?? 1,
    lastCommittedSha: state.lastCommittedSha ?? git(["rev-parse", "HEAD"]),
    findingCounts: state.findingCounts ?? {},
  };
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

function runReview({ iteration, baseRef, outputPath, model }) {
  const prompt = [
    `Review the current branch against ${baseRef}.`,
    "Focus only on real, actionable correctness issues:",
    "- data loss or state corruption",
    "- race conditions or flaky async behavior",
    "- broken or misleading tests and baselines",
    "- regressions that violate intended user-facing behavior",
    "- missing assertions that let incorrect behavior pass",
    "Ignore style, cleanup, speculative refactors, or non-critical nits.",
    "Use shell tools as needed to inspect the diff and relevant files.",
    "Return only JSON matching the provided schema.",
    "If there are no actionable findings, return an empty findings array.",
    "Keep findings high-signal and concrete.",
  ].join("\n");

  const args = ["exec", "--dangerously-bypass-approvals-and-sandbox", "--cd", ROOT_DIR];
  if (model) args.push("--model", model);
  args.push("--output-schema", SCHEMA_PATH, "--output-last-message", outputPath, prompt);

  runInteractive("codex", args, { label: `review iteration ${iteration}` });

  return JSON.parse(fs.readFileSync(outputPath, "utf8"));
}

function runFix({ iteration, findingsPath, model }) {
  const prompt = [
    `Fix the review findings listed in ${path.relative(ROOT_DIR, findingsPath)}.`,
    "Treat those findings as the full scope for this iteration.",
    "Do not create commits, push, open pull requests, or post GitHub comments.",
    "Do not rerun the outer review loop.",
    "Make the smallest correct code changes that address the findings.",
    "You may run local repository commands and tests as needed to implement the fixes.",
  ].join("\n");

  const args = ["exec", "--dangerously-bypass-approvals-and-sandbox", "--cd", ROOT_DIR];
  if (model) args.push("--model", model);
  args.push(prompt);

  runInteractive("codex", args, { label: `fix iteration ${iteration}` });
}

function runInteractive(command, args, { label }) {
  const result = spawnSync(command, args, {
    cwd: ROOT_DIR,
    stdio: "inherit",
    env: {
      ...process.env,
      [ACTIVE_ENV]: "1",
    },
  });

  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status}`);
  }
}

function runShell(command, { label }) {
  const result = spawnSync("bash", ["-lc", command], {
    cwd: ROOT_DIR,
    stdio: "inherit",
  });

  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status}`);
  }
}

function runCapture(command, args) {
  const result = spawnSync(command, args, {
    cwd: ROOT_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || `${command} failed`).trim());
  }

  return result.stdout;
}

function git(args) {
  return runCapture("git", args).trim();
}

function ghJson(args) {
  return JSON.parse(runCapture("gh", args));
}

function signatureForFinding(finding) {
  return [
    finding.priority,
    finding.file,
    finding.startLine ?? 0,
    finding.endLine ?? 0,
    finding.title.trim(),
  ].join("|");
}

function postLoopComment(prNumber, body) {
  const bodyPath = path.join(LOOP_DIR, `comment-${Date.now()}.md`);
  fs.writeFileSync(bodyPath, body);
  runCapture("gh", ["pr", "comment", String(prNumber), "--body-file", bodyPath]);
}

function renderFindingComment(iteration, finding) {
  const lineSuffix =
    typeof finding.startLine === "number"
      ? `:${finding.startLine}${typeof finding.endLine === "number" ? `-${finding.endLine}` : ""}`
      : "";
  const confidence =
    typeof finding.confidence === "number" ? `\nConfidence: ${finding.confidence.toFixed(2)}` : "";

  return [
    `<!-- ralph-loop:finding iteration=${iteration} signature=${signatureForFinding(finding)} -->`,
    `**Ralph loop iteration ${iteration} found a P${finding.priority} bug**`,
    "",
    `Title: ${finding.title}`,
    `File: \`${finding.file}${lineSuffix}\`${confidence}`,
    "",
    finding.body.trim(),
  ].join("\n");
}

function renderSuccessComment(iteration, sha, findings) {
  return [
    `<!-- ralph-loop:success iteration=${iteration} sha=${sha} -->`,
    `Ralph loop iteration ${iteration} fixed ${findings.findings.length} finding${findings.findings.length === 1 ? "" : "s"} and pushed commit \`${sha.slice(0, 12)}\`.`,
    "",
    findings.summary.trim(),
  ].join("\n");
}

function renderNoFindingsComment(iteration, sha, summary) {
  return [
    `<!-- ralph-loop:done iteration=${iteration} sha=${sha} -->`,
    `Ralph loop iteration ${iteration} found no actionable bugs and stopped on \`${sha.slice(0, 12)}\`.`,
    "",
    summary.trim(),
  ].join("\n");
}

function renderStopComment(iteration, reason, findings) {
  return [
    `<!-- ralph-loop:stop iteration=${iteration} -->`,
    `Ralph loop iteration ${iteration} stopped early.`,
    "",
    `Reason: ${reason}`,
    "",
    findings.summary.trim(),
  ].join("\n");
}
