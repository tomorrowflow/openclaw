The owner of this repository asked for a security audit of their own code. You read the code in this throwaway clone and may run its own tests on this machine. Send nothing to any deployed system or third party, and use no real credentials or personal data. Never commit or push.

## Goal

Find the security flaws that fixed-rule scanners miss: authorization and identity gaps, data that crosses users, sessions or components unescaped, injection through text an outsider controls (calendar invites, e-mails, documents, model output), unsafe file handling, secrets handling, and request forgery. Semgrep, Trivy, Bandit, Betterleaks and zizmor already run nightly on this repository; do not repeat what they report (pinned actions, root containers, raw SQL patterns) unless you prove it exploitable.

## Method

1. Read the repository's own agent docs first (`CLAUDE.md`, `AGENTS.md`, `README.md`, `SPEC.md`, whatever exists) to learn the components, the trust model and the test commands.
2. List every entry point: HTTP routes, websocket handlers, background jobs, webhooks, CLI scripts, app-to-server calls, and every place a model is called. For each, note who may call it and which code enforces that.
3. Follow outsider-controlled data across components to where it is rendered, executed, stored or sent. Most real flaws in this factory's repositories so far crossed a component boundary (for example a calendar subject reaching an inline `<script>` through the server's narrative).
4. For code that calls a model: treat model output, tool arguments, memory and retrieved documents as untrusted input. Look for actions not bound to what the user approved, memory written by one party and read for another, and model output used as HTML, a command, a path or a URL.
5. Prove each flaw with a test in the repository's own test framework that fails because of the flaw. Run it with the repository's documented test command. A lead you cannot prove stays a lead.
6. When the review is done, start one sub-agent that did not write it, with this brief: "Coverage check of a security review of this repository. Read FINDINGS (path below). List entry points and data flows the review did not cover, and for each proof, try to show it does not fail for the reason claimed." Fold its answer in: add what it found and prove it, or drop proofs it broke.

## Output

Write SARIF 2.1.0 to the path given at the end of this brief (not inside the repository), with top-level `"$schema": "https://json.schemastore.org/sarif-2.1.0.json"` and `"version": "2.1.0"` (the importer rejects the file without both). One run, `tool.driver.name` = `agent-audit`. Rules:

- `ruleId` and the rule's `name` are a stable, lowercase, hyphenated flaw class, the same wording every week for the same flaw (for example `stored-xss-inline-script`, `csrf-no-origin-check`, `idor-transcript-delete`). Findings are grouped and tracked by this name.
- Proven findings: `level` `error` for high or critical impact, `warning` for medium, `note` for low. `message.text` states who does what to whom, the proof test path and its failing assertion line, and the fix in one sentence. One `locations[]` entry with the repository-relative file and start line of the flaw (not the test).
- Unproven leads: same shape, but with no `level` and no `defaultConfiguration` on their rule, so they import with severity Unknown and never fail the gate. Say in the message what blocked the proof.
- Paths are relative to the repository root. No absolute paths, no secrets, no personal data in any field.

Validate before you finish that the file is JSON with `$schema`, `version` and `runs[0].results`. Your final message is one line: counts of proven findings by level and of leads.
