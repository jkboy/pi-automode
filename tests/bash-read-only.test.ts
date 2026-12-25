import test from "node:test";
import assert from "node:assert/strict";
import { analyzeBash, isReadOnlyBash } from "../extensions/auto-mode.ts";
import { baseConfig, setupHookTest } from "./test-helpers.ts";

const readOnly = (command: string) => isReadOnlyBash(analyzeBash(command));

test("plain inspection commands are read-only", () => {
	for (const command of [
		"git status --short",
		"git log --oneline -5 | head -3",
		"git -C packages/web diff --stat HEAD~1",
		"git ls-files --others --exclude-standard",
		"git branch --show-current",
		"git stash list",
		"cd server && ls -la && wc -l src/index.ts",
		"grep -rn 'foo|bar' src | sort -u | head -20",
		"rg -n decisionJudge extensions 2>/dev/null",
		"cat package.json 2>&1 | jq '.scripts'",
		"sed -n 10,40p src/index.ts",
		"sed -n '5p' src/index.ts",
		"find src -name '*.ts' -type f",
		"date +%F",
		"date -u -d yesterday +%F",
		"sort a.txt | uniq -c",
	]) {
		assert.equal(readOnly(command), true, command);
	}
});

test("anything that can write, execute, or change state goes to review", () => {
	for (const command of [
		"git branch -D main",
		"git branch topic",
		"git stash drop",
		"git push",
		"git -c alias.log='!rm -rf x' log",
		"git diff --output=/etc/passwd",
		"git diff --outp=x",
		"git diff --ext-diff",
		"git grep -O'rm -rf x' foo",
		"git grep --op=vim foo",
		"git grep --open-files-in-pager=vim foo",
		"find . -delete",
		"find . -exec rm {} +",
		"find . -fprint out.txt",
		"rg --pre ./run.sh foo",
		"sed -i s/a/b/ file",
		"sed -n 'w out.txt' file",
		"sed -n '1e rm x' file",
		"sed 's/a/b/' file",
		"sort -o out.txt in.txt",
		"sort --o=out.txt in.txt",
		"sort --compress-program=./x in.txt",
		"uniq in.txt out.txt",
		"date -s 2020-01-01",
		"date --se=2020-01-01",
		"date 010100002026",
		"file -C -m magic",
		"echo hi > out.txt",
		"echo hi >> out.txt",
		"{ ls; } > out.txt",
		"cat <<EOF\nhi\nEOF",
		"ls; rm x",
		"ls & rm x",
		"ls $(rm x)",
		"ls `rm x`",
		"cat <(rm x)",
		"for f in *; do cat \"$f\"; done",
		"grep foo $FLAGS",
		"PATH=. ls",
		"LD_PRELOAD=./x.so ls",
		"/tmp/x/grep foo",
		"./ls",
		"bash -c ls",
		"env ls",
		"xargs rm",
		"node -e 1",
		"awk '{system(\"x\")}' f",
		"tee out.txt",
		"unknown-tool --version",
		"",
	]) {
		assert.equal(readOnly(command), false, command);
	}
});

test("reads that can expose credentials go to review", () => {
	for (const command of [
		"cat ~/.ssh/config",
		"cat .env.local",
		"git show HEAD:.env",
		"cat ~/.pi/agent/models.json",
		"cat \"$HOME/.aws/credentials\"",
		"grep -r api_key .",
		"cat /proc/self/environ",
		"jq -n env",
		"jq -n '$ENV.HOME'",
		"jq -nf prog.jq",
		"cat //attacker/share/x",
		"cat '\\\\attacker\\share\\x'",
	]) {
		assert.equal(readOnly(command), false, command);
	}
});

test("the tier is opt-in and yields to permission rules", async () => {
	const call = (hook: Awaited<ReturnType<typeof setupHookTest>>, command: string) =>
		hook.emit(
			"tool_call",
			{ type: "tool_call", toolCallId: "1", toolName: "bash", input: { command } },
			hook.ctx,
		) as Promise<{ block?: boolean } | undefined>;

	const off = await setupHookTest();
	await call(off, "git status");
	assert.equal(off.classifierCalls, 1);

	const on = await setupHookTest({ config: baseConfig({ readOnlyBashFastPath: true }) });
	assert.equal((await call(on, "git status"))?.block, undefined);
	assert.equal(on.classifierCalls, 0);
	assert.equal(on.entries.at(-1).data.lastKind, "read-only-bash");
	assert.equal(on.entries.at(-1).data.lastDurationMs, undefined);
	await call(on, "npm test");
	assert.equal(on.classifierCalls, 1);
	assert.equal(typeof on.entries.at(-1).data.lastDurationMs, "number");
});
