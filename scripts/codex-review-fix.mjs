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
    pr,
    headSha: headBeforeReview,
    outputPath: reviewOutputPath,
    model,
  });
  const confirmedOutputPath = path.join(LOOP_DIR, `iteration-${iteration}-confirmed.json`);
  const confirmed = runConfirm({
    iteration,
    baseRef: reviewBaseRef,
    pr,
    headSha: headBeforeReview,
    reviewPath: reviewOutputPath,
    outputPath: confirmedOutputPath,
    model,
  });

  const signatures = confirmed.findings.map(signatureForFinding);
  const hasRepeatedSet =
    signatures.length > 0 && signatures.every((signature) => (state.findingCounts[signature] ?? 0) >= 1);

  if (confirmed.findings.length === 0) {
    postLoopComment(
      pr.number,
      renderNoFindingsComment(iteration, headBeforeReview, confirmed.summary || findings.summary)
    );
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
        confirmed
      )
    );
    throw new Error("Loop stopped because the same finding set repeated.");
  }

  const prFileMap = buildPrFileMap(pr.number);
  for (const finding of confirmed.findings) {
    postInlineFindingComment(pr, prFileMap, headBeforeReview, iteration, finding);
  }
  const nextFindingCounts = { ...state.findingCounts };
  for (const finding of confirmed.findings) {
    const signature = signatureForFinding(finding);
    nextFindingCounts[signature] = (nextFindingCounts[signature] ?? 0) + 1;
  }

  runFix({
    iteration,
    pr,
    headSha: headBeforeReview,
    findingsPath: confirmedOutputPath,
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
  const commitMessage = `ralph loop iteration ${iteration}: fix ${confirmed.findings.length} finding${confirmed.findings.length === 1 ? "" : "s"}`;
  git(["commit", "-m", commitMessage]);
  git(["push", "-u", "origin", currentBranch]);

  const headAfterCommit = git(["rev-parse", "HEAD"]);
  postLoopComment(pr.number, renderSuccessComment(iteration, headAfterCommit, confirmed));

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
    "number,url,baseRefName,headRefOid",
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
    "number,url,baseRefName,headRefOid",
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

function runReview({ iteration, baseRef, pr, headSha, outputPath, model }) {
  const prompt = [
    `Review the current PR changeset: PR #${pr.number} (${pr.url}), head ${headSha}, against ${baseRef}.`,
    "Focus only on issues introduced or exposed by this PR changeset.",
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

function runConfirm({ iteration, baseRef, pr, headSha, reviewPath, outputPath, model }) {
  const prompt = [
    `Independently validate the review findings in ${path.relative(ROOT_DIR, reviewPath)} against the current PR changeset PR #${pr.number} (${pr.url}), head ${headSha}, against ${baseRef}.`,
    "Do not assume the prior reviewer is correct.",
    "Keep only findings you independently verify as real and actionable in the current code.",
    "Return only JSON matching the provided schema.",
    "If none survive validation, return an empty findings array.",
  ].join("\n");

  const args = ["exec", "--dangerously-bypass-approvals-and-sandbox", "--cd", ROOT_DIR];
  if (model) args.push("--model", model);
  args.push("--output-schema", SCHEMA_PATH, "--output-last-message", outputPath, prompt);

  runInteractive("codex", args, { label: `confirm iteration ${iteration}` });

  return JSON.parse(fs.readFileSync(outputPath, "utf8"));
}

function runFix({ iteration, pr, headSha, findingsPath, model }) {
  const prompt = [
    `Fix the independently confirmed review findings listed in ${path.relative(ROOT_DIR, findingsPath)} for the current PR changeset PR #${pr.number} (${pr.url}), head ${headSha}.`,
    "Treat those findings as the full scope for this iteration.",
    "Do not create commits, push, open pull requests, or post GitHub comments.",
    "Do not rerun the outer review loop.",
    "Re-validate each confirmed finding against the current code before editing, and skip any item you conclude is not real.",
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

function ghApiJson(method, endpoint, payload) {
  const args = ["api", endpoint, "--method", method];
  let payloadPath;

  if (payload !== undefined) {
    payloadPath = path.join(LOOP_DIR, `gh-payload-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(payloadPath, JSON.stringify(payload));
    args.push("--input", payloadPath);
  }

  try {
    return JSON.parse(runCapture("gh", args));
  } finally {
    if (payloadPath) fs.rmSync(payloadPath, { force: true });
  }
}

function buildPrFileMap(prNumber) {
  const files = ghApiJson("GET", `repos/${repoName}/pulls/${prNumber}/files?per_page=100`);
  return new Map(files.map((file) => [file.filename, file]));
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

function resolveInlineCommentLine(file, requestedLine) {
  const patch = file.patch;
  if (typeof patch !== "string" || patch.length === 0) {
    throw new Error(`PR file ${file.filename} has no patch; cannot create an inline review comment`);
  }

  const visibleRightLines = [];
  let rightLine = null;

  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      const match = /@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;
      rightLine = Number.parseInt(match[1], 10);
      continue;
    }
    if (rightLine === null) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      visibleRightLines.push(rightLine);
      rightLine += 1;
      continue;
    }
    if (line.startsWith(" ") || line === "") {
      visibleRightLines.push(rightLine);
      rightLine += 1;
      continue;
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      continue;
    }
  }

  if (visibleRightLines.length === 0) {
    throw new Error(`Could not locate any right-side diff lines for ${file.filename}`);
  }

  if (visibleRightLines.includes(requestedLine)) {
    return requestedLine;
  }

  return visibleRightLines.reduce((best, candidate) =>
    Math.abs(candidate - requestedLine) < Math.abs(best - requestedLine) ? candidate : best
  );
}

function postInlineFindingComment(pr, prFileMap, headSha, iteration, finding) {
  const file = prFileMap.get(finding.file);
  if (!file) {
    throw new Error(`Finding file ${finding.file} is not part of PR #${pr.number}`);
  }

  const requestedLine = finding.startLine ?? finding.endLine;
  if (typeof requestedLine !== "number") {
    throw new Error(`Finding ${finding.title} is missing a line number for inline review comment creation`);
  }

  const line = resolveInlineCommentLine(file, requestedLine);
  ghApiJson("POST", `repos/${repoName}/pulls/${pr.number}/comments`, {
    body: renderInlineFindingComment(iteration, finding, line, requestedLine),
    commit_id: headSha,
    path: file.filename,
    side: "RIGHT",
    line,
  });
}

function renderInlineFindingComment(iteration, finding, line, requestedLine) {
  const lineSuffix =
    typeof finding.startLine === "number"
      ? `:${finding.startLine}${typeof finding.endLine === "number" ? `-${finding.endLine}` : ""}`
      : "";
  const confidence =
    typeof finding.confidence === "number" ? `\nConfidence: ${finding.confidence.toFixed(2)}` : "";

  return [
    `<!-- ralph-loop:inline iteration=${iteration} signature=${signatureForFinding(finding)} -->`,
    `**Ralph loop iteration ${iteration} found a P${finding.priority} bug**`,
    "",
    `Title: ${finding.title}`,
    `File: \`${finding.file}${lineSuffix}\``,
    `PR diff line: \`${line}\`${line !== requestedLine ? ` (nearest commentable line to requested line ${requestedLine})` : ""}${confidence}`,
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
