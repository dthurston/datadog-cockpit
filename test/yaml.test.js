// Unit tests for the line-based YAML helpers in src/datadog.js.
// Run with: node test/yaml.test.js
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

// Minimal stubs so the module's IIFE can load outside Cockpit.
const sandbox = {
    cockpit: { gettext: s => s },
    document: { addEventListener() {}, documentElement: { classList: { toggle() {} } } },
    localStorage: { getItem: () => null },
};
sandbox.window = sandbox;
sandbox.window.matchMedia = () => ({ matches: false });
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "datadog.js"), "utf8"), sandbox);
const { yamlGet, yamlGetList, yamlSet } = sandbox.__ddYaml;

// Shaped like the stock datadog.yaml template.
const SAMPLE = [
    "#########################",
    "## Basic Configuration ##",
    "#########################",
    "",
    "## @param api_key - string - required",
    "api_key: abcdef0123456789abcdef0123456789",
    "",
    "## @param site - string - optional - default: datadoghq.com",
    "# site: datadoghq.com",
    "",
    "## @param tags  - list of key:value elements - optional",
    "# tags:",
    "#   - team:infra",
    "",
    "# logs_enabled: false",
    "",
    "apm_config:",
    "  ## @param enabled",
    "  enabled: true",
    "  # env: none",
    "",
    "process_config:",
    "  process_collection:",
    "    enabled: false",
    "  container_collection:",
    "    enabled: true",
    "",
    "hostname_fqdn: false",
    "",
].join("\n");

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log("ok - " + name);
}

test("reads top-level and nested scalars", () => {
    assert.strictEqual(yamlGet(SAMPLE, ["api_key"]), "abcdef0123456789abcdef0123456789");
    assert.strictEqual(yamlGet(SAMPLE, ["site"]), null);
    assert.strictEqual(yamlGet(SAMPLE, ["apm_config", "enabled"]), "true");
    assert.strictEqual(yamlGet(SAMPLE, ["process_config", "process_collection", "enabled"]), "false");
    assert.strictEqual(yamlGet(SAMPLE, ["process_config", "container_collection", "enabled"]), "true");
    assert.strictEqual(yamlGet(SAMPLE, ["hostname"]), null, "must not match hostname_fqdn");
});

test("replaces the commented template line instead of appending", () => {
    const out = yamlSet(SAMPLE, ["site"], "datadoghq.eu");
    assert.ok(out.includes('\nsite: "datadoghq.eu"\n'));
    assert.ok(!out.includes("# site:"));
    assert.strictEqual(yamlGet(out, ["site"]), "datadoghq.eu");
});

test("updates an existing active key in place", () => {
    const out = yamlSet(SAMPLE, ["api_key"], "newkey");
    assert.strictEqual(yamlGet(out, ["api_key"]), "newkey");
    assert.strictEqual(out.split("\n").length, SAMPLE.split("\n").length);
});

test("nested set touches only the right key", () => {
    const out = yamlSet(SAMPLE, ["process_config", "process_collection", "enabled"], true);
    assert.strictEqual(yamlGet(out, ["process_config", "process_collection", "enabled"]), "true");
    assert.strictEqual(yamlGet(out, ["process_config", "container_collection", "enabled"]), "true");
    assert.strictEqual(yamlGet(out, ["apm_config", "enabled"]), "true");
});

test("creates missing nested blocks", () => {
    const out = yamlSet("api_key: x\n", ["logs_config", "container_collect_all"], true);
    assert.ok(out.includes("logs_config:\n  container_collect_all: true"));
    const out2 = yamlSet(SAMPLE, ["apm_config", "receiver_port"], "8126");
    assert.strictEqual(yamlGet(out2, ["apm_config", "receiver_port"]), "8126");
    assert.strictEqual(yamlGet(out2, ["apm_config", "enabled"]), "true");
    // inserted inside apm_config, before process_config
    assert.ok(out2.indexOf("receiver_port") < out2.indexOf("process_config:"));
});

test("lists: write as flow sequence, read back, replace block list", () => {
    let out = yamlSet(SAMPLE, ["tags"], ["team:infra", "role:db"]);
    assert.deepStrictEqual(Array.from(yamlGetList(out, ["tags"])), ["team:infra", "role:db"]);
    const block = "tags:\n  - a:1\n  - b:2\nenv: prod\n";
    assert.deepStrictEqual(Array.from(yamlGetList(block, ["tags"])), ["a:1", "b:2"]);
    out = yamlSet(block, ["tags"], ["c:3"]);
    assert.strictEqual(out, 'tags: ["c:3"]\nenv: prod\n');
    out = yamlSet(block, ["tags"], null);
    assert.strictEqual(out, "# tags:\nenv: prod\n");
});

test("null comments out a top-level key and is a no-op when missing", () => {
    const out = yamlSet("hostname: foo\nenv: x\n", ["hostname"], null);
    assert.strictEqual(out, "# hostname: foo\nenv: x\n");
    assert.strictEqual(yamlSet(SAMPLE, ["env"], null), SAMPLE);
});

test("quoting round-trips special characters", () => {
    const out = yamlSet("", ["env"], 'we"ird: #value');
    assert.strictEqual(yamlGet(out, ["env"]), 'we"ird: #value');
    assert.strictEqual(yamlGet("env: 'it''s'\n", ["env"]), "it's");
    assert.strictEqual(yamlGet("env: prod # comment\n", ["env"]), "prod");
});

console.log("\n" + passed + " tests passed");
