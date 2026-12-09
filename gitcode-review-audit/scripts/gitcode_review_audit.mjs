#!/usr/bin/env node
/**
 * gitcode_review_audit.mjs
 *
 * End-to-end helper CLI for the `gitcode-review-audit` ("最高Review") skill.
 * Zero third-party dependencies; wraps the authenticated official `gitcode` CLI.
 *
 * Subcommands:
 *   check-auth   [--expected-user <login>]
 *   fetch        --pr <url> --out <dir> [--expected-user <login>] [--signature <text>] [--clone] [--reference-repo <path>]
 *   plan-replies --audit-input <json> --verdicts <json> --out <json> [--expected-user <login>] [--prefix <text>] [--signature <text>] [--force-comments <id1,id2>]
 *   post-replies --plan <json> [--expected-user <login>] [--dry-run | --execute] [--limit <n>] [--receipt <json>]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const TARGET_VERDICTS = new Set([
  "false_positive",
  "flawed_suggestion_or_inaccurate",
]);

const ALL_VERDICTS = new Set([
  "false_positive",
  "flawed_suggestion_or_inaccurate",
  "valid",
  "low_priority_or_preexisting",
]);

const DEFAULT_PREFIX = "【Review】";
const DEFAULT_SIGNATURE = "——最高Review";

// ---------------------------------------------------------------------------
// Argument parsing & configuration helpers
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
        continue;
      }
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { command, flags, positional };
}

function resolveExpectedUser(flagValue, fallback = null) {
  if (typeof flagValue === "string" && flagValue.trim()) {
    return flagValue.trim();
  }
  if (fallback && String(fallback).trim()) {
    return String(fallback).trim();
  }
  const envUser = process.env.GITCODE_AUDIT_USER;
  if (typeof envUser === "string" && envUser.trim()) {
    return envUser.trim();
  }
  return null;
}

function resolveFormatting(flags, fallback = {}) {
  const prefix =
    typeof flags.prefix === "string"
      ? flags.prefix
      : typeof fallback.prefix === "string"
        ? fallback.prefix
        : typeof process.env.GITCODE_AUDIT_PREFIX === "string"
          ? process.env.GITCODE_AUDIT_PREFIX
          : DEFAULT_PREFIX;

  const signature =
    typeof flags.signature === "string"
      ? flags.signature
      : typeof fallback.signature === "string"
        ? fallback.signature
        : typeof process.env.GITCODE_AUDIT_SIGNATURE === "string"
          ? process.env.GITCODE_AUDIT_SIGNATURE
          : DEFAULT_SIGNATURE;

  return { prefix, signature };
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function die(message, code = 1, details = undefined) {
  const payload = { ok: false, error: message, ...(details ? { details } : {}) };
  console.error(JSON.stringify(payload, null, 2));
  process.exit(code);
}

// ---------------------------------------------------------------------------
// Process execution (UTF-8 safe across Windows / macOS / Linux)
// ---------------------------------------------------------------------------

function findWindowsGcJs(cmd) {
  const candidates = [];
  if (process.env.APPDATA) {
    candidates.push(
      path.join(process.env.APPDATA, "npm", "node_modules", "@gitcode-cli", "cli", "bin", "gc.js"),
    );
  }
  const whereRes = spawnSync("where.exe", [cmd], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (whereRes.status === 0 && whereRes.stdout) {
    for (const line of whereRes.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const dir = path.dirname(trimmed);
      candidates.push(path.join(dir, "node_modules", "@gitcode-cli", "cli", "bin", "gc.js"));
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolveGitCodeCommand() {
  const candidates = ["gitcode", "gitcode-npm"];

  for (const name of candidates) {
    const res = runRaw(name, ["version"]);
    if (res.status === 0 && /gitcode version/i.test(`${res.stdout}\n${res.stderr}`)) {
      return name;
    }
  }
  die("Official GitCode CLI (`gitcode` or `gitcode-npm`) not found or incompatible.", 2);
}

function runRaw(cmd, args, options = {}) {
  const isWin = process.platform === "win32";
  // On Windows, `gitcode` may be installed as `.ps1` / `.cmd` shim in npm global bin.
  // Resolve directly to `node <gc.js>` when possible to avoid cmd.exe/PowerShell escaping issues.
  let executable = cmd;
  let finalArgs = args;
  let useShell = false;

  if (isWin && (cmd === "gitcode" || cmd === "gitcode-npm")) {
    const gcJs = findWindowsGcJs(cmd);
    if (gcJs) {
      executable = process.execPath;
      finalArgs = [gcJs, ...args];
    } else {
      useShell = true;
    }
  }

  return spawnSync(executable, finalArgs, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: useShell,
    windowsHide: true,
    ...options,
  });
}

function runGitCode(gcCmd, args, { allowFailure = false } = {}) {
  const fullArgs = [...args, "--no-update-check"];
  const res = runRaw(gcCmd, fullArgs);
  if (res.error) {
    if (allowFailure) return res;
    die(`Failed to spawn ${gcCmd}: ${res.error.message}`);
  }
  if (res.status !== 0 && !allowFailure) {
    die(`Command failed: ${gcCmd} ${args.join(" ")}`, res.status || 1, {
      stderr: (res.stderr || "").trim(),
      stdout: (res.stdout || "").trim().slice(0, 1000),
    });
  }
  return res;
}

function runGit(args, { cwd, allowFailure = false } = {}) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error && !allowFailure) {
    die(`Failed to run git: ${res.error.message}`);
  }
  if (res.status !== 0 && !allowFailure) {
    die(`git ${args.join(" ")} failed`, res.status || 1, {
      stderr: (res.stderr || "").trim(),
    });
  }
  return res;
}

// ---------------------------------------------------------------------------
// GitCode helpers
// ---------------------------------------------------------------------------

function parsePrUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl).trim());
  } catch {
    die(`Invalid PR URL: ${rawUrl}`);
  }
  const host = url.hostname.toLowerCase();
  if (!/(^|\.)(gitcode\.com|atomgit\.com)$/.test(host)) {
    die(`Unsupported host "${host}". Expected gitcode.com or atomgit.com.`);
  }
  const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:pull|pulls|merge_requests)\/(\d+)\/?$/);
  if (!match) {
    die(`Could not parse owner/repo/number from PR URL path: ${url.pathname}`);
  }
  return {
    host,
    owner: match[1],
    repo: match[2],
    fullRepo: `${match[1]}/${match[2]}`,
    number: Number(match[3]),
    url: `https://gitcode.com/${match[1]}/${match[2]}/pull/${match[3]}`,
  };
}

function getAuthStatus(gcCmd) {
  const res = runGitCode(gcCmd, ["auth", "status"], { allowFailure: true });
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
  const loggedInMatch = combined.match(/Logged in as\s+([^\s(]+)/i);
  return {
    authenticated: res.status === 0 && Boolean(loggedInMatch),
    login: loggedInMatch ? loggedInMatch[1] : null,
    rawSummary: combined
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/token/i.test(l))
      .join(" | "),
  };
}

function assertAuth(gcCmd, expectedUser) {
  const auth = getAuthStatus(gcCmd);
  if (!auth.authenticated || !auth.login) {
    die("GitCode CLI is not authenticated. Please run `gitcode auth login --web` in your terminal.", 3, {
      code: "blocked: auth-required",
    });
  }
  if (expectedUser && auth.login.toLowerCase() !== expectedUser.toLowerCase()) {
    die(
      `Authenticated GitCode account is "${auth.login}", expected "${expectedUser}". Please switch account via \`gitcode auth login --web\`.`,
      3,
      {
        code: "blocked: account-mismatch",
        actual: auth.login,
        expected: expectedUser,
      },
    );
  }
  return auth;
}

function runGitCodeReadWithRetry(gcCmd, args, maxAttempts = 3) {
  let lastRes;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    lastRes = runGitCode(gcCmd, args, { allowFailure: true });
    if (lastRes.status === 0) return lastRes;
    const errText = `${lastRes.stderr || ""}\n${lastRes.stdout || ""}`;
    const transient = /timeout|canceled|EOF|reset|502|503|504/i.test(errText);
    if (!transient || attempt === maxAttempts) break;
  }
  die(`Command failed: ${gcCmd} ${args.join(" ")}`, lastRes?.status || 1, {
    stderr: (lastRes?.stderr || "").trim(),
    stdout: (lastRes?.stdout || "").trim().slice(0, 1000),
  });
}

function fetchPrMetadata(gcCmd, fullRepo, prNumber) {
  // Prefer lightweight REST PR endpoint over `pr view --json`, which enriches full diff stats and can time out on large PRs.
  const apiRes = runGitCode(gcCmd, ["api", `repos/${fullRepo}/pulls/${prNumber}`], { allowFailure: true });
  const res = apiRes.status === 0
    ? apiRes
    : runGitCodeReadWithRetry(gcCmd, ["pr", "view", String(prNumber), "-R", fullRepo, "--json"], 2);
  let data;
  try {
    data = JSON.parse(res.stdout);
  } catch (err) {
    die(`Failed to parse PR metadata JSON: ${err.message}`);
  }
  return {
    number: data.number ?? prNumber,
    title: data.title ?? "",
    state: data.state ?? "",
    author: data.user?.login ?? "",
    html_url: data.html_url ?? "",
    base_ref: data.base?.ref ?? "",
    base_sha: data.base?.sha ?? "",
    head_ref: data.head?.ref ?? "",
    head_sha: data.head?.sha ?? "",
    head_repo_full_name: data.head?.repo?.full_name ?? fullRepo,
    updated_at: data.updated_at ?? "",
  };
}

function fetchAllPrComments(gcCmd, fullRepo, prNumber) {
  const all = [];
  const perPage = 100;
  for (let page = 1; page <= 20; page += 1) {
    const endpoint = `repos/${fullRepo}/pulls/${prNumber}/comments?page=${page}&per_page=${perPage}`;
    const res = runGitCodeReadWithRetry(gcCmd, ["api", endpoint], 3);
    let batch;
    try {
      batch = JSON.parse(res.stdout);
    } catch (err) {
      die(`Failed to parse PR comments JSON (page ${page}): ${err.message}`);
    }
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < perPage) break;
  }
  return all;
}

function fetchCommentDetail(gcCmd, fullRepo, commentId) {
  const endpoint = `repos/${fullRepo}/pulls/comments/${commentId}`;
  const res = runGitCode(gcCmd, ["api", endpoint], { allowFailure: true });
  if (res.status !== 0) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function normalizeNewlines(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function formatAndValidateReplyBody(rawText, { prefix = DEFAULT_PREFIX, signature = DEFAULT_SIGNATURE } = {}) {
  let body = normalizeNewlines(rawText).trim();
  if (!body) {
    throw new Error("Reply body cannot be empty.");
  }

  // Ensure single leading prefix when configured
  if (prefix && !body.startsWith(prefix)) {
    body = `${prefix}${body}`;
  }

  // Strip any existing trailing signature occurrences to guarantee exactly one when configured
  if (signature) {
    const escapedSig = escapeRegExp(signature);
    const sigPattern = new RegExp(`(?:\\n\\s*)*${escapedSig}\\s*$`);
    while (sigPattern.test(body)) {
      body = body.replace(sigPattern, "").trimEnd();
    }
    body = `${body}\n\n${signature}`;
  }

  // Strict self-check
  if (prefix && !body.startsWith(prefix)) {
    throw new Error(`Reply body must start with ${prefix}`);
  }
  if (signature) {
    const sigMatches = body.match(new RegExp(escapeRegExp(signature), "g")) || [];
    if (sigMatches.length !== 1 || !body.endsWith(`\n\n${signature}`)) {
      throw new Error(`Reply body must end with exactly one "${signature}" separated by a blank line.`);
    }
  }
  return body;
}

function verifyReadbackBody(
  expectedBody,
  actualBody,
  { prefix = DEFAULT_PREFIX, signature = DEFAULT_SIGNATURE } = {},
) {
  const exp = normalizeNewlines(expectedBody).trimEnd();
  const act = normalizeNewlines(actualBody).trimEnd();
  const issues = [];
  if (act !== exp) issues.push("exact_text_mismatch");
  if (prefix && !act.startsWith(prefix)) issues.push("missing_prefix");
  if (signature) {
    const sigCount = (act.match(new RegExp(escapeRegExp(signature), "g")) || []).length;
    if (sigCount !== 1 || !act.endsWith(signature)) issues.push("invalid_signature");
  }
  if (act.includes("???") && !exp.includes("???")) issues.push("suspected_encoding_corruption");
  return {
    ok: issues.length === 0,
    issues,
  };
}

function writeUtf8TempFile(prefix, ext, content) {
  const name = `${prefix}-${crypto.randomUUID()}.${ext}`;
  const filePath = path.join(os.tmpdir(), name);
  fs.writeFileSync(filePath, content, { encoding: "utf8" });
  return filePath;
}

// ---------------------------------------------------------------------------
// Subcommand: check-auth
// ---------------------------------------------------------------------------

function cmdCheckAuth(flags) {
  const gcCmd = resolveGitCodeCommand();
  const expectedUser = resolveExpectedUser(flags["expected-user"]);
  const auth = assertAuth(gcCmd, expectedUser);
  console.log(JSON.stringify({
    ok: true,
    gitcode_command: gcCmd,
    login: auth.login,
    expected_user: expectedUser || auth.login,
    account_pinned: Boolean(expectedUser),
  }, null, 2));
}

// ---------------------------------------------------------------------------
// Subcommand: fetch
// ---------------------------------------------------------------------------

function cmdFetch(flags) {
  if (!flags.pr) die("Missing required flag: --pr <PR_URL>");
  if (!flags.out) die("Missing required flag: --out <output_dir>");

  const gcCmd = resolveGitCodeCommand();
  const expectedUser = resolveExpectedUser(flags["expected-user"]);
  const formatting = resolveFormatting(flags);
  const auth = assertAuth(gcCmd, expectedUser);
  const activeUser = auth.login;
  const prRef = parsePrUrl(flags.pr);
  const outDir = path.resolve(flags.out);
  fs.mkdirSync(outDir, { recursive: true });

  const pr = fetchPrMetadata(gcCmd, prRef.fullRepo, prRef.number);
  const allComments = fetchAllPrComments(gcCmd, prRef.fullRepo, prRef.number);

  const diffComments = allComments.filter(
    (c) => c.comment_type === "diff_comment" || c.comment_type === "DiffNote",
  );

  const enriched = diffComments.map((c, idx) => {
    const detail = fetchCommentDetail(gcCmd, prRef.fullRepo, c.id);
    const pos = detail?.position || {};
    const replies = Array.isArray(c.reply) ? c.reply : [];
    const expectedReplies = replies.filter(
      (r) => (r.user?.login || "").toLowerCase() === activeUser.toLowerCase(),
    );
    const hasSignature = formatting.signature
      ? expectedReplies.some((r) => String(r.body || "").includes(formatting.signature))
      : false;
    return {
      index: idx + 1,
      id: c.id,
      discussion_id: c.discussion_id || detail?.discussion_id || null,
      author: c.user?.login || "",
      created_at: c.created_at || "",
      updated_at: c.updated_at || "",
      resolved: Boolean(c.resolved),
      is_outdated: Boolean(detail?.is_outdated),
      path: pos.new_path || pos.old_path || c.diff_file || null,
      new_line: pos.new_line ?? c.diff_position?.start_new_line ?? null,
      old_line: pos.old_line ?? null,
      comment_head_sha: pos.head_sha || null,
      body: c.body || "",
      replies: replies.map((r) => ({
        id: r.id,
        author: r.user?.login || "",
        created_at: r.created_at || "",
        body: r.body || "",
      })),
      already_replied_by_expected_user: expectedReplies.length > 0,
      already_replied_with_signature: hasSignature,
      expected_user_reply_ids: expectedReplies.map((r) => r.id),
    };
  });

  // Optional isolated read-only git snapshot (never touches user workspace)
  let snapshot = null;
  if (flags.clone) {
    const repoDir = path.join(outDir, "repo");
    const remoteUrl = `https://gitcode.com/${prRef.fullRepo}.git`;
    if (!fs.existsSync(path.join(repoDir, ".git"))) {
      const cloneArgs = ["clone", "--no-checkout", "--filter=blob:none"];
      if (typeof flags["reference-repo"] === "string" && fs.existsSync(flags["reference-repo"])) {
        cloneArgs.push("--reference-if-able", path.resolve(flags["reference-repo"]));
      }
      cloneArgs.push(remoteUrl, repoDir);
      const cloneRes = runGit(cloneArgs, { allowFailure: true });
      if (cloneRes.status !== 0) {
        // Fallback without partial clone filter if remote does not support it
        fs.rmSync(repoDir, { recursive: true, force: true });
        const fallbackArgs = ["clone", "--no-checkout"];
        if (typeof flags["reference-repo"] === "string" && fs.existsSync(flags["reference-repo"])) {
          fallbackArgs.push("--reference-if-able", path.resolve(flags["reference-repo"]));
        }
        fallbackArgs.push(remoteUrl, repoDir);
        runGit(fallbackArgs);
      }
    }
    const fetchTargets = [`+refs/pull/${prRef.number}/head:refs/remotes/origin/pr-${prRef.number}`];
    if (pr.base_ref) {
      fetchTargets.push(`+refs/heads/${pr.base_ref}:refs/remotes/origin/${pr.base_ref}`);
    }
    runGit(["fetch", "origin", ...fetchTargets], { cwd: repoDir });
    const targetRef = pr.head_sha || `refs/remotes/origin/pr-${prRef.number}`;
    runGit(["checkout", "--detach", targetRef], { cwd: repoDir });

    const mergeBaseRes = pr.base_ref
      ? runGit(["merge-base", `refs/remotes/origin/${pr.base_ref}`, "HEAD"], {
          cwd: repoDir,
          allowFailure: true,
        })
      : { status: 1, stdout: "" };
    const mergeBase = mergeBaseRes.status === 0 ? mergeBaseRes.stdout.trim() : pr.base_sha;

    const diffPath = path.join(outDir, "pr.diff");
    if (mergeBase) {
      const diffRes = runGit(["diff", `${mergeBase}..HEAD`], { cwd: repoDir });
      fs.writeFileSync(diffPath, diffRes.stdout, "utf8");
    }
    snapshot = {
      repo_dir: repoDir,
      checked_out_sha: runGit(["rev-parse", "HEAD"], { cwd: repoDir }).stdout.trim(),
      merge_base: mergeBase || null,
      diff_path: mergeBase ? diffPath : null,
    };
  }

  const auditInput = {
    schema_version: 1,
    fetched_at: new Date().toISOString(),
    gitcode_command: gcCmd,
    expected_user: activeUser,
    formatting,
    pr: {
      ...prRef,
      ...pr,
    },
    snapshot,
    total_comments: allComments.length,
    diff_comment_count: enriched.length,
    discussions: enriched,
  };

  const inputPath = path.join(outDir, "audit_input.json");
  fs.writeFileSync(inputPath, JSON.stringify(auditInput, null, 2), "utf8");

  const mdLines = [
    `# PR #${pr.number} 已有行级检视意见清单`,
    "",
    `- 仓库：\`${prRef.fullRepo}\``,
    `- 标题：${pr.title}`,
    `- 状态：${pr.state} | 作者：\`${pr.author}\``,
    `- Head：\`${pr.head_ref}\` @ \`${pr.head_sha}\``,
    `- Base：\`${pr.base_ref}\` @ \`${pr.base_sha}\``,
    `- 复核账号：\`${activeUser}\``,
    `- 行级检视意见总数：${enriched.length}`,
    "",
  ];
  for (const d of enriched) {
    mdLines.push(`## D${d.index} | id=${d.id} | author=${d.author} | resolved=${d.resolved} | outdated=${d.is_outdated}`);
    mdLines.push(`- discussion_id: \`${d.discussion_id}\``);
    mdLines.push(`- location: \`${d.path || "unknown"}:${d.new_line ?? "?"}\``);
    mdLines.push(`- already_replied_by_${activeUser}: ${d.already_replied_by_expected_user} (ids: ${JSON.stringify(d.expected_user_reply_ids)})`);
    mdLines.push("");
    mdLines.push(d.body.trim());
    if (d.replies.length > 0) {
      mdLines.push("");
      mdLines.push("### 已有回复");
      for (const r of d.replies) {
        mdLines.push(`- **${r.author}** (#${r.id}, ${r.created_at}): ${r.body.replace(/\s+/g, " ").slice(0, 180)}`);
      }
    }
    mdLines.push("\n---\n");
  }
  const mdPath = path.join(outDir, "discussions.md");
  fs.writeFileSync(mdPath, mdLines.join("\n"), "utf8");

  console.log(JSON.stringify({
    ok: true,
    audit_input: inputPath,
    discussions_md: mdPath,
    expected_user: activeUser,
    pr: {
      repo: prRef.fullRepo,
      number: pr.number,
      head_sha: pr.head_sha,
      state: pr.state,
    },
    diff_comment_count: enriched.length,
    already_replied_count: enriched.filter((d) => d.already_replied_by_expected_user).length,
    snapshot,
  }, null, 2));
}

// ---------------------------------------------------------------------------
// Subcommand: plan-replies
// ---------------------------------------------------------------------------

function cmdPlanReplies(flags) {
  if (!flags["audit-input"]) die("Missing required flag: --audit-input <json>");
  if (!flags.verdicts) die("Missing required flag: --verdicts <json>");
  if (!flags.out) die("Missing required flag: --out <reply_plan.json>");

  const auditInput = JSON.parse(fs.readFileSync(path.resolve(flags["audit-input"]), "utf8"));
  const verdictsDoc = JSON.parse(fs.readFileSync(path.resolve(flags.verdicts), "utf8"));
  const expectedUser = resolveExpectedUser(flags["expected-user"], auditInput.expected_user);
  const formatting = resolveFormatting(flags, auditInput.formatting || {});
  const forceIds = new Set(
    typeof flags["force-comments"] === "string"
      ? flags["force-comments"].split(",").map((s) => Number(s.trim())).filter(Boolean)
      : [],
  );

  if (verdictsDoc.pr?.head_sha && auditInput.pr?.head_sha && verdictsDoc.pr.head_sha !== auditInput.pr.head_sha) {
    die("head_sha mismatch between audit_input.json and verdicts.json.", 1, {
      audit_head_sha: auditInput.pr.head_sha,
      verdicts_head_sha: verdictsDoc.pr.head_sha,
    });
  }

  const byId = new Map(auditInput.discussions.map((d) => [Number(d.id), d]));
  const items = Array.isArray(verdictsDoc.verdicts) ? verdictsDoc.verdicts : [];

  const toPost = [];
  const skipped = [];
  const seenCommentIds = new Set();

  for (const v of items) {
    const cid = Number(v.comment_id);
    if (seenCommentIds.has(cid)) {
      die(`Duplicate verdict entry for comment_id ${cid}`);
    }
    seenCommentIds.add(cid);

    if (!ALL_VERDICTS.has(v.verdict)) {
      die(`Invalid verdict "${v.verdict}" for comment_id ${cid}`);
    }

    const disc = byId.get(cid);
    if (!disc) {
      die(`comment_id ${cid} not found in audit_input.json`);
    }
    if (v.discussion_id && disc.discussion_id && v.discussion_id !== disc.discussion_id) {
      die(`discussion_id mismatch for comment_id ${cid}: ${v.discussion_id} vs ${disc.discussion_id}`);
    }

    if (!TARGET_VERDICTS.has(v.verdict)) {
      skipped.push({
        comment_id: cid,
        discussion_id: disc.discussion_id,
        verdict: v.verdict,
        reason: "non_target_category",
        summary: v.summary || "",
      });
      continue;
    }

    if (!disc.discussion_id) {
      skipped.push({
        comment_id: cid,
        discussion_id: null,
        verdict: v.verdict,
        reason: "missing_discussion_id",
        summary: v.summary || "",
      });
      continue;
    }

    if (disc.is_outdated && !forceIds.has(cid)) {
      skipped.push({
        comment_id: cid,
        discussion_id: disc.discussion_id,
        verdict: v.verdict,
        reason: "discussion_outdated",
        summary: v.summary || "",
      });
      continue;
    }

    if (disc.already_replied_by_expected_user && !forceIds.has(cid)) {
      skipped.push({
        comment_id: cid,
        discussion_id: disc.discussion_id,
        verdict: v.verdict,
        reason: "already_replied_by_expected_user",
        existing_reply_ids: disc.expected_user_reply_ids,
        summary: v.summary || "",
      });
      continue;
    }

    let formattedBody;
    try {
      formattedBody = formatAndValidateReplyBody(v.reply_content, formatting);
    } catch (err) {
      die(`Invalid reply_content for comment_id ${cid}: ${err.message}`);
    }

    toPost.push({
      comment_id: cid,
      discussion_id: disc.discussion_id,
      original_author: disc.author,
      location: `${disc.path || "unknown"}:${disc.new_line ?? "?"}`,
      verdict: v.verdict,
      summary: v.summary || "",
      body: formattedBody,
    });
  }

  const plan = {
    schema_version: 1,
    created_at: new Date().toISOString(),
    expected_user: expectedUser,
    formatting,
    pr: {
      fullRepo: auditInput.pr.fullRepo,
      owner: auditInput.pr.owner,
      repo: auditInput.pr.repo,
      number: auditInput.pr.number,
      head_sha: auditInput.pr.head_sha,
      url: auditInput.pr.url,
    },
    counts: {
      total_verdicts: items.length,
      to_post: toPost.length,
      skipped: skipped.length,
    },
    to_post: toPost,
    skipped,
  };

  const outPath = path.resolve(flags.out);
  fs.writeFileSync(outPath, JSON.stringify(plan, null, 2), "utf8");
  console.log(JSON.stringify({
    ok: true,
    plan_path: outPath,
    expected_user: expectedUser,
    formatting,
    counts: plan.counts,
    to_post_preview: toPost.map((p) => ({
      comment_id: p.comment_id,
      discussion_id: p.discussion_id,
      original_author: p.original_author,
      location: p.location,
      verdict: p.verdict,
      summary: p.summary,
    })),
    skipped,
  }, null, 2));
}

// ---------------------------------------------------------------------------
// Subcommand: post-replies
// ---------------------------------------------------------------------------

function cmdPostReplies(flags) {
  if (!flags.plan) die("Missing required flag: --plan <reply_plan.json>");
  const execute = Boolean(flags.execute) && !Boolean(flags["dry-run"]);
  const limit = flags.limit ? Number(flags.limit) : Infinity;

  const plan = JSON.parse(fs.readFileSync(path.resolve(flags.plan), "utf8"));
  const expectedUser = resolveExpectedUser(flags["expected-user"], plan.expected_user);
  const formatting = resolveFormatting(flags, plan.formatting || {});

  const gcCmd = resolveGitCodeCommand();
  const auth = assertAuth(gcCmd, expectedUser);

  // Re-verify live PR head_sha before any write
  const livePr = fetchPrMetadata(gcCmd, plan.pr.fullRepo, plan.pr.number);
  if (livePr.state && livePr.state !== "open") {
    die(`PR #${plan.pr.number} is not open (state=${livePr.state}).`, 4, { code: "blocked: pr-not-open" });
  }
  if (plan.pr.head_sha && livePr.head_sha && livePr.head_sha !== plan.pr.head_sha) {
    die(
      `PR #${plan.pr.number} head_sha changed since audit (${plan.pr.head_sha} -> ${livePr.head_sha}). Re-audit required.`,
      4,
      { code: "blocked: head-changed", planned_head: plan.pr.head_sha, live_head: livePr.head_sha },
    );
  }

  // Re-fetch live comments right before posting for strict idempotency
  const liveComments = fetchAllPrComments(gcCmd, plan.pr.fullRepo, plan.pr.number);
  const liveById = new Map(liveComments.map((c) => [Number(c.id), c]));

  const results = [];
  let postedCount = 0;

  for (const item of plan.to_post) {
    if (postedCount >= limit) break;

    // Re-validate formatting before sending
    const validatedBody = formatAndValidateReplyBody(item.body, formatting);

    const liveParent = liveById.get(Number(item.comment_id));
    if (!liveParent) {
      results.push({
        comment_id: item.comment_id,
        discussion_id: item.discussion_id,
        status: "skipped_parent_not_found",
      });
      continue;
    }

    const liveReplies = Array.isArray(liveParent.reply) ? liveParent.reply : [];
    const existingByUser = liveReplies.find(
      (r) => (r.user?.login || "").toLowerCase() === auth.login.toLowerCase(),
    );
    if (existingByUser) {
      results.push({
        comment_id: item.comment_id,
        discussion_id: item.discussion_id,
        status: "skipped_live_already_replied",
        existing_reply_id: existingByUser.id,
      });
      continue;
    }

    if (!execute) {
      results.push({
        comment_id: item.comment_id,
        discussion_id: item.discussion_id,
        location: item.location,
        verdict: item.verdict,
        status: "dry_run_ready",
        body_length: validatedBody.length,
      });
      postedCount += 1;
      continue;
    }

    // Use official typed `gitcode pr reply` via direct Node->Go spawn (no shell, UTF-8 safe)
    const postRes = runGitCode(
      gcCmd,
      [
        "pr",
        "reply",
        String(plan.pr.number),
        "--discussion",
        String(item.discussion_id),
        "--body",
        validatedBody,
        "-R",
        plan.pr.fullRepo,
      ],
      { allowFailure: true },
    );

    if (postRes.status !== 0) {
      results.push({
        comment_id: item.comment_id,
        discussion_id: item.discussion_id,
        status: "post_failed",
        stderr: (postRes.stderr || "").trim(),
        stdout: (postRes.stdout || "").trim().slice(0, 500),
      });
      // Stop immediately on error rather than blasting remaining items
      break;
    }

    // Parse created reply id if CLI printed one (or match by author + new id on readback)
    const existingReplyIds = new Set(liveReplies.map((r) => Number(r.id)));
    let createdId = null;
    try {
      const parsed = JSON.parse(postRes.stdout);
      if (parsed && typeof parsed.id === "number") createdId = parsed.id;
    } catch {
      const idMatch = `${postRes.stdout}\n${postRes.stderr}`.match(/\b(?:id|comment)\D+(\d{6,})\b/i);
      if (idMatch) createdId = Number(idMatch[1]);
    }

    // Authoritative readback from live PR comments to confirm threading + exact UTF-8 body
    const afterComments = fetchAllPrComments(gcCmd, plan.pr.fullRepo, plan.pr.number);
    const afterParent = afterComments.find((c) => Number(c.id) === Number(item.comment_id));
    const afterReplies = Array.isArray(afterParent?.reply) ? afterParent.reply : [];
    const matchedReply = createdId
      ? afterReplies.find((r) => Number(r.id) === Number(createdId))
      : afterReplies.find(
          (r) =>
            !existingReplyIds.has(Number(r.id)) &&
            (r.user?.login || "").toLowerCase() === auth.login.toLowerCase(),
        );

    if (!matchedReply) {
      results.push({
        comment_id: item.comment_id,
        discussion_id: item.discussion_id,
        created_id: createdId,
        status: "readback_thread_not_found",
      });
      // Stop immediately if reply did not attach to target discussion thread!
      break;
    }

    const authorOk = (matchedReply.user?.login || "").toLowerCase() === auth.login.toLowerCase();
    let check = verifyReadbackBody(validatedBody, matchedReply.body, formatting);

    // If body mismatch detected, attempt one safe in-place edit via --body-file
    let repaired = false;
    if (!check.ok && matchedReply.id) {
      const tmpMd = writeUtf8TempFile("gitcode-review-audit-fix", "md", validatedBody);
      try {
        const editRes = runGitCode(
          gcCmd,
          [
            "pr",
            "comment",
            "edit",
            String(matchedReply.id),
            "-R",
            plan.pr.fullRepo,
            "--body-file",
            tmpMd,
          ],
          { allowFailure: true },
        );
        if (editRes.status === 0) {
          const recheckComments = fetchAllPrComments(gcCmd, plan.pr.fullRepo, plan.pr.number);
          const recheckParent = recheckComments.find((c) => Number(c.id) === Number(item.comment_id));
          const recheckReply = (recheckParent?.reply || []).find(
            (r) => Number(r.id) === Number(matchedReply.id),
          );
          if (recheckReply) {
            check = verifyReadbackBody(validatedBody, recheckReply.body, formatting);
            repaired = check.ok;
          }
        }
      } finally {
        fs.rmSync(tmpMd, { force: true });
      }
    }

    results.push({
      comment_id: item.comment_id,
      discussion_id: item.discussion_id,
      reply_id: matchedReply.id,
      reply_author: matchedReply.user?.login || "",
      author_verified: authorOk,
      readback_verified: check.ok,
      readback_issues: check.issues,
      repaired,
      status: authorOk && check.ok ? "posted_and_verified" : "posted_verification_failed",
    });

    postedCount += 1;

    if (!authorOk || !check.ok) {
      break;
    }
  }

  const receipt = {
    schema_version: 1,
    executed_at: new Date().toISOString(),
    mode: execute ? "execute" : "dry-run",
    expected_user: auth.login,
    pr: {
      fullRepo: plan.pr.fullRepo,
      number: plan.pr.number,
      head_sha: livePr.head_sha,
    },
    results,
  };

  if (flags.receipt) {
    fs.writeFileSync(path.resolve(flags.receipt), JSON.stringify(receipt, null, 2), "utf8");
  }

  const allOk = results.every((r) =>
    ["posted_and_verified", "dry_run_ready", "skipped_live_already_replied"].includes(r.status),
  );
  console.log(JSON.stringify({ ok: allOk, ...receipt }, null, 2));
  if (!allOk) process.exit(5);
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  switch (command) {
    case "check-auth":
      cmdCheckAuth(flags);
      break;
    case "fetch":
      cmdFetch(flags);
      break;
    case "plan-replies":
      cmdPlanReplies(flags);
      break;
    case "post-replies":
      cmdPostReplies(flags);
      break;
    default:
      die(
        "Usage: node gitcode_review_audit.mjs <check-auth|fetch|plan-replies|post-replies> [flags]",
        2,
      );
  }
}

main();
