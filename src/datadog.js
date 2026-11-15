/*
 * Cockpit module: Datadog Agent
 *
 * Manages a package-installed Datadog Agent (datadog-agent RPM) on RHEL:
 * systemd services, /etc/datadog-agent/datadog.yaml, conf.d integrations,
 * logs under /var/log/datadog, agent CLI commands and support flares.
 *
 * Plain JS on top of ../base1/cockpit.js. No inline scripts or styles, so it
 * works under Cockpit's default content security policy.
 */
(function () {
    "use strict";

    const _ = cockpit.gettext;

    const ETC = "/etc/datadog-agent";
    const MAIN_CONF = ETC + "/datadog.yaml";
    const CONF_D = ETC + "/conf.d";
    const LOG_DIR = "/var/log/datadog";
    const AGENT_FALLBACK = "/opt/datadog-agent/bin/agent/agent";
    const EMBED_PY = "/opt/datadog-agent/embedded/bin/python3";
    const MAIN_UNIT = "datadog-agent.service";
    const TABS = ["overview", "config", "integrations", "logs", "troubleshoot"];
    const SITES = [
        ["datadoghq.com", "US1 (datadoghq.com)"],
        ["us3.datadoghq.com", "US3 (us3.datadoghq.com)"],
        ["us5.datadoghq.com", "US5 (us5.datadoghq.com)"],
        ["datadoghq.eu", "EU1 (datadoghq.eu)"],
        ["ap1.datadoghq.com", "AP1 (ap1.datadoghq.com)"],
        ["ap2.datadoghq.com", "AP2 (ap2.datadoghq.com)"],
        ["ddog-gov.com", "US1-FED (ddog-gov.com)"],
    ];
    const NAME_RE = /^[A-Za-z0-9_.-]+$/;
    const LOG_MAX_LINES = 5000;

    const state = {
        tab: "overview",
        admin: false,
        installed: null,
        binary: null,
        python: false,
        pkgVersion: "",
        configTag: null,
        configLoaded: false,
        dirty: false,
        integrations: [],
        logProc: null,
        logLines: [],
        logRenderQueued: false,
        pollTimer: null,
    };

    /* ------------------------------------------------------------------ *
     * Small helpers
     * ------------------------------------------------------------------ */

    const $ = (sel, root) => (root || document).querySelector(sel);
    const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

    function h(tag, attrs) {
        const el = document.createElement(tag);
        if (attrs) {
            for (const [k, v] of Object.entries(attrs)) {
                if (v === null || v === undefined || v === false) continue;
                if (k === "class") el.className = v;
                else if (k === "text") el.textContent = v;
                else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
                else el.setAttribute(k, v === true ? "" : v);
            }
        }
        for (let i = 2; i < arguments.length; i++) {
            [].concat(arguments[i]).forEach(kid => {
                if (kid === null || kid === undefined || kid === false) return;
                el.append(kid.nodeType ? kid : String(kid));
            });
        }
        return el;
    }

    const stripAnsi = s => String(s || "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

    function timestamp() {
        const d = new Date();
        const p = n => String(n).padStart(2, "0");
        return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
    }

    /* Wrap a cockpit process/promise so it always resolves with {ok, out, message, problem}. */
    function capture(proc) {
        return new Promise(resolve => {
            proc.then(out => resolve({ ok: true, out: stripAnsi(out), message: "" }))
                .catch((ex, out) => resolve({
                    ok: false,
                    out: stripAnsi(out || ""),
                    message: stripAnsi((ex && ex.message) || String(ex)),
                    problem: ex && ex.problem,
                    exit: ex && ex.exit_status,
                }));
        });
    }

    function spawn(args, opts) {
        return cockpit.spawn(args, Object.assign({ err: "message", superuser: "try" }, opts || {}));
    }
    function spawnAdmin(args, opts) {
        return spawn(args, Object.assign({}, opts || {}, { superuser: "require" }));
    }
    function script(text, args, opts) {
        return cockpit.script(text, args || [], Object.assign({ err: "message", superuser: "try" }, opts || {}));
    }
    /* Agent CLI; stderr merged so the user sees everything the command printed. */
    function agent(args, opts) {
        return spawn([state.binary].concat(args), Object.assign({ err: "out" }, opts || {}));
    }

    async function must(proc, what) {
        const r = await capture(proc);
        if (!r.ok) throw new Error((what ? what + ": " : "") + (r.message || r.out).trim());
        return r.out;
    }

    function readFile(path, superuser) {
        const f = cockpit.file(path, { superuser: superuser || "try", max_read_size: 8 * 1024 * 1024 });
        return new Promise((resolve, reject) => {
            f.read()
                .then((content, tag) => { f.close(); resolve({ content, tag }) })
                .catch(err => { f.close(); reject(err) });
        });
    }

    /* ------------------------------------------------------------------ *
     * Notifications and dialogs
     * ------------------------------------------------------------------ */

    function toast(title, kind, detail) {
        kind = kind || "info";
        const t = h("div", { class: "dd-toast dd-" + kind, role: kind === "danger" ? "alert" : "status" },
                    h("div", { class: "dd-toast-body" },
                      h("strong", null, title),
                      detail ? h("pre", { class: "dd-toast-detail" }, detail) : null),
                    h("button", { class: "dd-close", "aria-label": _("Close"), onclick: () => t.remove() }, "×"));
        $("#toasts").append(t);
        if (kind !== "danger") setTimeout(() => t.remove(), 6000);
    }

    function fail(title, err) {
        toast(title, "danger", err && err.message ? err.message : String(err || ""));
    }

    function confirmDialog(opts) {
        return new Promise(resolve => {
            let result = false;
            const dlg = h("dialog", { class: "dd-dialog" },
                          h("h2", null, opts.title),
                          opts.body ? h("p", null, opts.body) : null,
                          h("div", { class: "dd-actions" },
                            h("button", {
                                class: "dd-btn " + (opts.danger ? "dd-danger" : "dd-primary"),
                                onclick: () => { result = true; dlg.close() },
                            }, opts.action || _("OK")),
                            h("button", { class: "dd-btn dd-link", onclick: () => dlg.close() }, _("Cancel"))));
            dlg.addEventListener("close", () => { dlg.remove(); resolve(result) });
            document.body.append(dlg);
            dlg.showModal();
        });
    }

    function outputDialog(title, text) {
        const pre = h("pre", { class: "dd-code dd-log" }, text);
        const dlg = h("dialog", { class: "dd-dialog dd-wide" },
                      h("h2", null, title), pre,
                      h("div", { class: "dd-actions" },
                        h("button", { class: "dd-btn dd-primary", onclick: () => dlg.close() }, _("Close"))));
        dlg.addEventListener("close", () => dlg.remove());
        document.body.append(dlg);
        dlg.showModal();
        return pre;
    }

    /* ------------------------------------------------------------------ *
     * Theme: follow Cockpit's shell style setting (light / dark / auto)
     * ------------------------------------------------------------------ */

    const darkQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

    function applyTheme() {
        let style = "auto";
        try { style = window.localStorage.getItem("shell:style") || "auto" } catch (e) { /* storage blocked */ }
        const dark = style === "dark" || (style === "auto" && darkQuery && darkQuery.matches);
        document.documentElement.classList.toggle("dd-dark", !!dark);
    }

    /* ------------------------------------------------------------------ *
     * Minimal line-based YAML editing.
     *
     * Only touches the lines for the key being set, so comments and the rest
     * of the file survive. Every save is validated by a real YAML parser.
     * ------------------------------------------------------------------ */

    const isSkippable = l => /^\s*(#|$)/.test(l);
    const indentOf = l => l.match(/^ */)[0].length;

    function unquote(v) {
        v = (v || "").trim();
        let m;
        if (v[0] === '"' && (m = v.match(/^"((?:[^"\\]|\\.)*)"/))) {
            try { return JSON.parse('"' + m[1] + '"') } catch (e) { return m[1] }
        }
        if (v[0] === "'" && (m = v.match(/^'((?:[^']|'')*)'/))) return m[1].replace(/''/g, "'");
        return v.replace(/\s+#.*$/, "").trim();
    }

    function yamlScalar(v) {
        if (typeof v === "boolean") return v ? "true" : "false";
        if (Array.isArray(v)) return "[" + v.map(x => JSON.stringify(String(x))).join(", ") + "]";
        return JSON.stringify(String(v));
    }

    /* End (exclusive) of the block that starts at line i with indent ind. */
    function blockEnd(lines, i, ind) {
        let j = i + 1;
        for (; j < lines.length; j++) {
            if (isSkippable(lines[j])) continue;
            if (indentOf(lines[j]) <= ind) break;
        }
        return j;
    }

    /* Find a key path like ["apm_config", "enabled"]. Returns {i, ind, end} or {missingAt, start, end, indent}. */
    function yamlFind(lines, keys) {
        let start = 0;
        let end = lines.length;
        let parentIndent = -1;
        for (let d = 0; d < keys.length; d++) {
            let childIndent = null;
            let found = -1;
            for (let i = start; i < end; i++) {
                const l = lines[i];
                if (isSkippable(l) || /^---/.test(l)) continue;
                const ind = indentOf(l);
                if (ind <= parentIndent) break;
                if (childIndent === null) childIndent = ind;
                if (ind !== childIndent) continue;
                const re = new RegExp("^ *" + keys[d].replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ":(\\s|$)");
                if (re.test(l)) { found = i; break }
            }
            if (found < 0) {
                return { missingAt: d, start, end, indent: childIndent === null ? parentIndent + 2 : childIndent };
            }
            const ind = indentOf(lines[found]);
            const bEnd = blockEnd(lines, found, ind);
            if (d === keys.length - 1) return { i: found, ind, end: bEnd };
            start = found + 1;
            end = bEnd;
            parentIndent = ind;
        }
        return null;
    }

    function yamlGet(text, keys) {
        const lines = (text || "").split("\n");
        const r = yamlFind(lines, keys);
        if (!r || r.missingAt !== undefined) return null;
        return unquote(lines[r.i].slice(lines[r.i].indexOf(":") + 1));
    }

    function yamlGetList(text, keys) {
        const lines = (text || "").split("\n");
        const r = yamlFind(lines, keys);
        if (!r || r.missingAt !== undefined) return [];
        const inline = lines[r.i].slice(lines[r.i].indexOf(":") + 1).trim();
        if (inline.startsWith("[")) {
            return inline.replace(/^\[|\].*$/g, "").split(",").map(unquote).filter(Boolean);
        }
        const out = [];
        for (let j = r.i + 1; j < r.end; j++) {
            const m = lines[j].match(/^\s*-\s+(.*)$/);
            if (m && !isSkippable(lines[j])) out.push(unquote(m[1]));
        }
        return out;
    }

    /* Remove child lines (more indented, non-blank) of the block at r. */
    function dropChildren(lines, r) {
        const keep = [];
        for (let j = r.i + 1; j < r.end; j++) {
            if (lines[j].trim() === "" || (isSkippable(lines[j]) && indentOf(lines[j]) <= r.ind)) keep.push(lines[j]);
        }
        lines.splice(r.i + 1, r.end - r.i - 1, ...keep);
    }

    /* value === null comments the key out (top level) or deletes it (nested). */
    function yamlSet(text, keys, value) {
        const lines = (text || "").split("\n");
        const r = yamlFind(lines, keys);
        const key = keys[keys.length - 1];

        if (r && r.missingAt === undefined) {
            dropChildren(lines, r);
            if (value === null) {
                if (keys.length === 1) lines[r.i] = "# " + lines[r.i];
                else lines.splice(r.i, 1);
            } else {
                lines[r.i] = " ".repeat(r.ind) + key + ": " + yamlScalar(value);
            }
            return lines.join("\n");
        }
        if (value === null) return text;

        // Top-level scalar: prefer replacing the commented template line ("# site: datadoghq.com").
        if (keys.length === 1) {
            const re = new RegExp("^#[ \\t]?" + key + ":");
            const idx = lines.findIndex(l => re.test(l));
            if (idx >= 0) {
                lines[idx] = key + ": " + yamlScalar(value);
                return lines.join("\n");
            }
        }

        const d = r.missingAt;
        const block = [];
        for (let k = d; k < keys.length; k++) {
            const pad = " ".repeat(r.indent + 2 * (k - d));
            block.push(pad + keys[k] + ":" + (k === keys.length - 1 ? " " + yamlScalar(value) : ""));
        }
        if (d === 0) {
            while (lines.length && lines[lines.length - 1] === "") lines.pop();
            lines.push("", ...block, "");
        } else {
            // Insert right after the last real line of the parent block.
            let at = r.end;
            while (at > r.start && lines[at - 1].trim() === "") at--;
            lines.splice(at, 0, ...block);
        }
        return lines.join("\n");
    }

    /* ------------------------------------------------------------------ *
     * File saving with validation, backup, owner/mode/SELinux preservation
     * ------------------------------------------------------------------ */

    async function validateYaml(text) {
        if (!state.python) return { ok: true, skipped: true };
        const proc = cockpit.spawn([EMBED_PY, "-c",
            "import sys, yaml\ntry:\n    yaml.safe_load(sys.stdin)\nexcept yaml.YAMLError as e:\n    sys.stderr.write(str(e))\n    sys.exit(1)"],
                                   { err: "message" });
        proc.input(text);
        const r = await capture(proc);
        return { ok: r.ok, message: r.message };
    }

    async function saveFile(path, text, expectedTag) {
        const v = await validateYaml(text);
        if (!v.ok) throw new Error(_("Invalid YAML, nothing was saved:") + "\n" + v.message);

        let owner = "dd-agent:dd-agent";
        let mode = "640";
        const st = await capture(spawnAdmin(["stat", "-c", "%u:%g %a", path], { err: "ignore" }));
        if (st.ok && st.out.trim()) {
            [owner, mode] = st.out.trim().split(" ");
            await must(spawnAdmin(["cp", "-p", path, path + ".bak." + timestamp()]), _("Backup failed"));
        }

        const f = cockpit.file(path, { superuser: "require" });
        let tag;
        try {
            tag = await f.replace(text, expectedTag === undefined ? undefined : expectedTag);
        } catch (err) {
            if (err && err.problem === "change-conflict")
                throw new Error(_("The file changed on disk since it was loaded. Reload it and try again."));
            throw err;
        } finally {
            f.close();
        }

        await capture(script(
            'chown "$1" "$3"; chmod "$2" "$3"; if command -v restorecon >/dev/null 2>&1; then restorecon "$3"; fi; true',
            [owner, mode, path], { superuser: "require" }));
        showRestartBanner(true);
        return tag;
    }

    /* ------------------------------------------------------------------ *
     * Detection, permissions
     * ------------------------------------------------------------------ */

    async function detect() {
        const r = await capture(script(
            "command -v datadog-agent 2>/dev/null || { [ -x " + AGENT_FALLBACK + " ] && echo " + AGENT_FALLBACK + "; }\n" +
            "[ -x " + EMBED_PY + " ] && echo PY_OK\n" +
            "rpm -q --qf 'PKG=%{VERSION}-%{RELEASE}\\n' datadog-agent 2>/dev/null\n" +
            "true"));
        const lines = r.out.split("\n").map(s => s.trim()).filter(Boolean);
        state.binary = lines.find(l => l.startsWith("/")) || null;
        state.python = lines.includes("PY_OK");
        const pkg = lines.find(l => l.startsWith("PKG="));
        state.pkgVersion = pkg ? pkg.slice(4) : "";
        state.installed = !!state.binary;
        document.body.classList.toggle("dd-missing", !state.installed);
    }

    function updateAdmin() {
        $("#limited-banner").hidden = state.admin;
        $$("[data-admin]").forEach(el => {
            el.disabled = !state.admin;
            if (!state.admin) el.title = _("Requires administrative access");
            else el.removeAttribute("title");
        });
        $("#cfg-text").readOnly = !state.admin;
    }

    function showRestartBanner(show) {
        $("#restart-banner").hidden = !show;
    }

    /* ------------------------------------------------------------------ *
     * Overview
     * ------------------------------------------------------------------ */

    async function loadServices() {
        const list = await capture(script(
            "systemctl list-unit-files --type=service --no-legend --plain 'datadog*' 2>/dev/null | awk '{print $1}'"));
        const units = list.out.split("\n").map(s => s.trim()).filter(u => u.endsWith(".service"));
        if (!units.length) return [];
        const show = await capture(spawn(["systemctl", "show",
            "-p", "Id,Description,LoadState,ActiveState,SubState,UnitFileState,ActiveEnterTimestamp",
            "--"].concat(units), { err: "ignore" }));
        const svcs = show.out.split(/\n\s*\n/).map(block => {
            const o = {};
            block.split("\n").forEach(l => {
                const i = l.indexOf("=");
                if (i > 0) o[l.slice(0, i)] = l.slice(i + 1);
            });
            return o;
        }).filter(o => o.Id);
        svcs.sort((a, b) => (a.Id === MAIN_UNIT ? -1 : b.Id === MAIN_UNIT ? 1 : a.Id.localeCompare(b.Id)));
        return svcs;
    }

    function statePill(svc) {
        const a = svc.ActiveState;
        const cls = a === "active" ? "dd-ok" : a === "failed" ? "dd-bad" : a === "activating" || a === "reloading" ? "dd-warn" : "";
        return h("span", { class: "dd-pill " + cls }, a + (svc.SubState && svc.SubState !== a ? " (" + svc.SubState + ")" : ""));
    }

    async function unitAction(unit, action) {
        if (action === "stop" && unit === MAIN_UNIT) {
            const ok = await confirmDialog({
                title: _("Stop the Datadog Agent?"),
                body: _("This host stops sending metrics, logs and traces to Datadog until the agent is started again."),
                action: _("Stop"),
                danger: true,
            });
            if (!ok) return;
        }
        const r = await capture(spawnAdmin(["systemctl", action, unit]));
        if (r.ok) {
            toast(cockpit.format(_("$0: $1 done"), unit, action), "success");
            if (unit === MAIN_UNIT && (action === "restart" || action === "start")) showRestartBanner(false);
        } else {
            fail(cockpit.format(_("Could not $0 $1"), action, unit), new Error(r.message));
        }
        refreshOverview();
    }

    function renderServices(svcs) {
        const body = $("#services-body");
        body.replaceChildren();
        if (!svcs.length) {
            body.append(h("tr", null, h("td", { colspan: "5", class: "dd-muted" }, _("No datadog services found."))));
            return;
        }
        svcs.forEach(svc => {
            const active = svc.ActiveState === "active" || svc.ActiveState === "activating";
            const actions = h("div", { class: "dd-actions dd-right" });
            if (active) {
                actions.append(h("button", { class: "dd-btn dd-secondary dd-sm", "data-admin": true, onclick: () => unitAction(svc.Id, "restart") }, _("Restart")));
                actions.append(h("button", { class: "dd-btn dd-secondary dd-sm", "data-admin": true, onclick: () => unitAction(svc.Id, "stop") }, _("Stop")));
            } else {
                actions.append(h("button", { class: "dd-btn dd-primary dd-sm", "data-admin": true, onclick: () => unitAction(svc.Id, "start") }, _("Start")));
            }
            if (svc.UnitFileState === "enabled")
                actions.append(h("button", { class: "dd-btn dd-link dd-sm", "data-admin": true, onclick: () => unitAction(svc.Id, "disable") }, _("Disable")));
            else if (svc.UnitFileState === "disabled")
                actions.append(h("button", { class: "dd-btn dd-link dd-sm", "data-admin": true, onclick: () => unitAction(svc.Id, "enable") }, _("Enable")));

            body.append(h("tr", null,
                          h("td", null, h("div", { class: "dd-strong" }, svc.Id), h("div", { class: "dd-muted dd-small" }, svc.Description || "")),
                          h("td", null, statePill(svc)),
                          h("td", null, svc.UnitFileState || "—"),
                          h("td", { class: "dd-small" }, active && svc.ActiveEnterTimestamp ? svc.ActiveEnterTimestamp : "—"),
                          h("td", null, actions)));
        });
        updateAdmin();
    }

    function renderAgentCard(main, facts) {
        const hdr = $("#hdr-state");
        const a = main ? main.ActiveState : "unknown";
        hdr.textContent = a === "active" ? _("Running") : a === "failed" ? _("Failed") : a === "inactive" ? _("Stopped") : a;
        hdr.className = "dd-pill " + (a === "active" ? "dd-ok" : a === "failed" ? "dd-bad" : "dd-warn");

        const actions = $("#agent-actions");
        actions.replaceChildren();
        if (a === "active") {
            actions.append(h("button", { class: "dd-btn dd-primary dd-sm", "data-admin": true, onclick: () => unitAction(MAIN_UNIT, "restart") }, _("Restart")));
            actions.append(h("button", { class: "dd-btn dd-secondary dd-sm", "data-admin": true, onclick: () => unitAction(MAIN_UNIT, "stop") }, _("Stop")));
        } else {
            actions.append(h("button", { class: "dd-btn dd-primary dd-sm", "data-admin": true, onclick: () => unitAction(MAIN_UNIT, "start") }, _("Start")));
        }

        const dl = $("#agent-facts");
        dl.replaceChildren();
        facts.forEach(([k, v]) => dl.append(h("dt", null, k), h("dd", null, v)));
        updateAdmin();
    }

    function maskKey(k) {
        if (!k) return _("not set");
        if (k.length <= 8) return "••••";
        return "••••••••" + k.slice(-4);
    }

    async function refreshOverview(full) {
        if (!state.installed) return;
        const svcs = await loadServices();
        const main = svcs.find(s => s.Id === MAIN_UNIT);
        renderServices(svcs);

        if (full || !state.facts) {
            const [ver, host, conf] = await Promise.all([
                capture(agent(["version"])),
                capture(agent(["hostname"])),
                readFile(MAIN_CONF).catch(() => null),
            ]);
            const text = conf && conf.content;
            const version = ver.ok ? ver.out.split(" - ")[0].trim() : "—";
            state.facts = [
                [_("Version"), version],
                [_("Package"), state.pkgVersion ? "datadog-agent-" + state.pkgVersion : "—"],
                [_("Hostname"), host.ok ? host.out.trim().split("\n").pop() : "—"],
                [_("Site"), text ? (yamlGet(text, ["site"]) || "datadoghq.com " + _("(default)")) : _("unreadable")],
                [_("API key"), text ? maskKey(yamlGet(text, ["api_key"])) : _("unreadable")],
                [_("Config"), MAIN_CONF],
                [_("Binary"), state.binary],
            ];
        }
        renderAgentCard(main, state.facts);
    }

    async function refreshHealth() {
        const out = $("#health-out");
        out.textContent = _("Checking…");
        const r = await capture(agent(["health"]));
        out.textContent = (r.out || r.message).trim() || _("No output");
        out.classList.toggle("dd-text-ok", r.ok && /PASS/.test(r.out));
        out.classList.toggle("dd-text-bad", !r.ok || /FAIL/.test(r.out));
    }

    function renderInstall() {
        const site = $("#install-site").value || "datadoghq.com";
        $("#install-cmd").textContent =
            'DD_API_KEY=<YOUR_API_KEY> DD_SITE="' + site + '" \\\n' +
            '  bash -c "$(curl -L https://install.datadoghq.com/scripts/install_script_agent7.sh)"';
    }

    async function loadOverview() {
        $("#install-card").hidden = !!state.installed;
        $("#overview-body").hidden = !state.installed;
        if (!state.installed) {
            $("#hdr-state").textContent = _("Not installed");
            $("#hdr-state").className = "dd-pill";
            renderInstall();
            return;
        }
        await refreshOverview(true);
        refreshHealth();
    }

    /* ------------------------------------------------------------------ *
     * Configuration
     * ------------------------------------------------------------------ */

    function fillQuickForm(text) {
        $("#q-api-key").value = yamlGet(text, ["api_key"]) || "";
        const site = yamlGet(text, ["site"]) || "datadoghq.com";
        const sel = $("#q-site");
        if (![...sel.options].some(o => o.value === site)) sel.append(h("option", { value: site }, site));
        sel.value = site;
        $("#q-hostname").value = yamlGet(text, ["hostname"]) || "";
        $("#q-env").value = yamlGet(text, ["env"]) || "";
        $("#q-tags").value = yamlGetList(text, ["tags"]).join(", ");
        $("#q-logs").checked = yamlGet(text, ["logs_enabled"]) === "true";
        // apm_config.enabled defaults to true when unset
        $("#q-apm").checked = yamlGet(text, ["apm_config", "enabled"]) !== "false";
        $("#q-process").checked = yamlGet(text, ["process_config", "process_collection", "enabled"]) === "true";
    }

    function setDirty(d) {
        state.dirty = d;
        $("#cfg-dirty").hidden = !d;
    }

    async function loadConfig(force) {
        if (!state.installed) return;
        if (state.configLoaded && state.dirty && !force) return;
        try {
            const { content, tag } = await readFile(MAIN_CONF);
            state.configTag = tag;
            $("#cfg-text").value = content || "";
            fillQuickForm(content || "");
            state.configLoaded = true;
            setDirty(false);
        } catch (err) {
            $("#cfg-text").value = "";
            fail(_("Could not read datadog.yaml"), err.problem === "access-denied" ? new Error(_("Administrative access is required to read this file.")) : err);
        }
    }

    async function saveConfig(text) {
        try {
            state.configTag = await saveFile(MAIN_CONF, text, state.configTag);
            $("#cfg-text").value = text;
            fillQuickForm(text);
            setDirty(false);
            state.facts = null;
            toast(_("datadog.yaml saved"), "success");
        } catch (err) {
            fail(_("Save failed"), err);
        }
    }

    function applyQuickForm() {
        let text = $("#cfg-text").value;
        const val = (id) => $(id).value.trim();
        text = yamlSet(text, ["api_key"], val("#q-api-key") || null);
        text = yamlSet(text, ["site"], val("#q-site") === "datadoghq.com" && yamlGet(text, ["site"]) === null ? null : val("#q-site"));
        text = yamlSet(text, ["hostname"], val("#q-hostname") || null);
        text = yamlSet(text, ["env"], val("#q-env") || null);
        const tags = val("#q-tags").split(",").map(s => s.trim()).filter(Boolean);
        text = yamlSet(text, ["tags"], tags.length ? tags : null);
        text = yamlSet(text, ["logs_enabled"], $("#q-logs").checked);
        text = yamlSet(text, ["apm_config", "enabled"], $("#q-apm").checked);
        text = yamlSet(text, ["process_config", "process_collection", "enabled"], $("#q-process").checked);
        return text;
    }

    /* ------------------------------------------------------------------ *
     * Integrations (conf.d)
     * ------------------------------------------------------------------ */

    function classify(files) {
        const isYaml = f => /\.ya?ml$/.test(f);
        const active = files.filter(f => isYaml(f) && f !== "auto_conf.yaml");
        const hasDefault = files.some(f => /\.ya?ml\.default$/.test(f));
        const hasAuto = files.includes("auto_conf.yaml");
        const hasExample = files.some(f => /\.ya?ml\.example$/.test(f));
        const disabled = files.filter(f => /\.ya?ml\.disabled$/.test(f));
        let st = "available";
        if (active.length) st = "enabled";
        else if (hasDefault) st = "default";
        else if (disabled.length) st = "disabled";
        else if (hasAuto) st = "autodiscovery";
        else if (!hasExample) st = "other";
        return { state: st, active, disabled, hasExample, hasDefault, hasAuto };
    }

    async function loadIntegrations() {
        if (!state.installed) return;
        const r = await capture(script(
            'cd "$1" 2>/dev/null || exit 0\n' +
            'for d in *.d; do [ -d "$d" ] || continue; printf "%s\\t" "${d%.d}"; ls -1A "$d" 2>/dev/null | tr "\\n" "/"; printf "\\n"; done',
            [CONF_D]));
        if (!r.ok) { fail(_("Could not list integrations"), new Error(r.message)); return }
        state.integrations = r.out.split("\n").filter(Boolean).map(line => {
            const [name, rest] = line.split("\t");
            const files = (rest || "").split("/").filter(f => f && !/\.bak\.\d+$/.test(f));
            return Object.assign({ name, files }, classify(files));
        });
        renderIntegrations();
    }

    const STATE_LABEL = {
        enabled: ["Enabled", "dd-ok"],
        default: ["Default", "dd-ok"],
        disabled: ["Disabled", "dd-warn"],
        available: ["Available", ""],
        autodiscovery: ["Autodiscovery", ""],
        other: ["Other", ""],
    };

    function renderIntegrations() {
        const q = $("#int-filter").value.trim().toLowerCase();
        const want = $("#int-state").value;
        const body = $("#int-body");
        body.replaceChildren();
        const rows = state.integrations.filter(it => (!q || it.name.toLowerCase().includes(q)) && (!want || it.state === want));
        const enabled = state.integrations.filter(it => it.state === "enabled" || it.state === "default").length;
        $("#int-summary").textContent = cockpit.format(_("($0 active of $1)"), enabled, state.integrations.length);

        if (!rows.length) {
            body.append(h("tr", null, h("td", { colspan: "4", class: "dd-muted" }, _("No integrations match."))));
            return;
        }
        rows.forEach(it => {
            const dir = CONF_D + "/" + it.name + ".d/";
            const [label, cls] = STATE_LABEL[it.state];
            const fileLinks = h("div", { class: "dd-files" },
                                it.files.map(f => h("button", {
                                    class: "dd-chip" + (/\.ya?ml$/.test(f) && f !== "auto_conf.yaml" ? " dd-chip-active" : ""),
                                    title: _("Open ") + dir + f,
                                    onclick: () => openEditor(dir + f, { readOnly: !/\.ya?ml$/.test(f) || f === "auto_conf.yaml", integration: it }),
                                }, f)));
            const actions = h("div", { class: "dd-actions dd-right" });
            const example = it.files.find(f => /^conf\.ya?ml\.example$/.test(f)) || it.files.find(f => /\.example$/.test(f));
            const def = it.files.find(f => /\.default$/.test(f));

            if (it.state === "enabled" || it.state === "default") {
                actions.append(h("button", { class: "dd-btn dd-secondary dd-sm", "data-admin": true, onclick: () => runCheck(it.name) }, _("Run check")));
            }
            if (it.state === "enabled") {
                actions.append(h("button", { class: "dd-btn dd-link dd-sm", "data-admin": true, onclick: () => disableIntegration(it) }, _("Disable")));
            } else if (it.state === "disabled") {
                actions.append(h("button", { class: "dd-btn dd-primary dd-sm", "data-admin": true, onclick: () => reenableIntegration(it) }, _("Re-enable")));
            } else if (example || def) {
                actions.append(h("button", {
                    class: "dd-btn dd-primary dd-sm",
                    "data-admin": true,
                    onclick: () => enableFromTemplate(it, dir + (def && it.state === "default" ? def : example || def)),
                }, it.state === "default" ? _("Customize") : _("Enable")));
            }

            body.append(h("tr", null,
                          h("td", { class: "dd-strong" }, it.name),
                          h("td", null, h("span", { class: "dd-pill " + cls }, _(label))),
                          h("td", null, fileLinks),
                          h("td", null, actions)));
        });
        updateAdmin();
    }

    async function runCheck(name) {
        if (!NAME_RE.test(name)) return;
        const pre = outputDialog(cockpit.format(_("Check: $0"), name), _("Running…"));
        const r = await capture(spawnAdmin(["runuser", "-u", "dd-agent", "--", state.binary, "check", name], { err: "out" }));
        pre.textContent = (r.out || r.message).trim() || _("No output");
        pre.classList.toggle("dd-text-bad", !r.ok);
    }

    async function disableIntegration(it) {
        const ok = await confirmDialog({
            title: cockpit.format(_("Disable $0?"), it.name),
            body: cockpit.format(_("Renames $0 to *.disabled. The agent stops running this check after a restart."), it.active.join(", ")),
            action: _("Disable"),
            danger: true,
        });
        if (!ok) return;
        const dir = CONF_D + "/" + it.name + ".d/";
        try {
            for (const f of it.active) {
                await must(spawnAdmin(["mv", "-f", "--", dir + f, dir + f + ".disabled"]), f);
            }
            toast(cockpit.format(_("$0 disabled"), it.name), "success");
            showRestartBanner(true);
        } catch (err) { fail(_("Disable failed"), err) }
        loadIntegrations();
    }

    async function reenableIntegration(it) {
        const dir = CONF_D + "/" + it.name + ".d/";
        try {
            for (const f of it.disabled) {
                await must(spawnAdmin(["mv", "-n", "--", dir + f, dir + f.replace(/\.disabled$/, "")]), f);
            }
            toast(cockpit.format(_("$0 re-enabled"), it.name), "success");
            showRestartBanner(true);
        } catch (err) { fail(_("Re-enable failed"), err) }
        loadIntegrations();
    }

    async function enableFromTemplate(it, templatePath) {
        try {
            const { content } = await readFile(templatePath);
            openEditor(CONF_D + "/" + it.name + ".d/conf.yaml", {
                initial: content || "",
                isNew: true,
                note: cockpit.format(_("Starting from $0. Edit, then save to create conf.yaml."), templatePath.split("/").pop()),
            });
        } catch (err) { fail(_("Could not read the template"), err) }
    }

    async function openEditor(path, opts) {
        opts = opts || {};
        let content = opts.initial || "";
        let tag = opts.isNew ? "-" : undefined;
        if (!opts.isNew) {
            try {
                const r = await readFile(path);
                content = r.content || "";
                tag = r.tag;
            } catch (err) { fail(_("Could not open file"), err); return }
        }
        const readOnly = !!opts.readOnly || !state.admin;
        const ta = h("textarea", { class: "dd-editor", spellcheck: "false", "aria-label": path });
        ta.value = content;
        ta.readOnly = readOnly;

        const status = h("span", { class: "dd-muted" }, opts.note || (readOnly ? _("Read-only") : ""));
        const saveBtn = h("button", { class: "dd-btn dd-primary", "data-admin": true, hidden: readOnly }, _("Save"));
        const validateBtn = h("button", { class: "dd-btn dd-secondary" }, _("Validate"));
        const closeBtn = h("button", { class: "dd-btn dd-link" }, _("Close"));
        const dlg = h("dialog", { class: "dd-dialog dd-wide" },
                      h("h2", null, h("code", null, path)), ta,
                      h("div", { class: "dd-actions" }, saveBtn, validateBtn, closeBtn, status));

        validateBtn.addEventListener("click", async () => {
            const v = await validateYaml(ta.value);
            status.textContent = v.skipped ? _("Validator not available") : v.ok ? _("YAML is valid") : v.message;
            status.className = v.ok ? "dd-text-ok" : "dd-text-bad";
        });
        saveBtn.addEventListener("click", async () => {
            saveBtn.disabled = true;
            try {
                tag = await saveFile(path, ta.value, tag);
                toast(cockpit.format(_("Saved $0"), path), "success");
                dlg.close();
                loadIntegrations();
            } catch (err) {
                status.textContent = err.message;
                status.className = "dd-text-bad";
            } finally {
                saveBtn.disabled = false;
            }
        });
        closeBtn.addEventListener("click", () => dlg.close());
        dlg.addEventListener("close", () => dlg.remove());
        document.body.append(dlg);
        updateAdmin();
        dlg.showModal();
        ta.focus();
    }

    /* ------------------------------------------------------------------ *
     * Logs
     * ------------------------------------------------------------------ */

    async function loadLogSources() {
        const sel = $("#log-source");
        const prev = sel.value;
        const r = await capture(script('ls -1 "$1"/*.log 2>/dev/null; true', [LOG_DIR]));
        sel.replaceChildren();
        r.out.split("\n").filter(Boolean).forEach(f => sel.append(h("option", { value: f }, f.split("/").pop())));
        sel.append(h("option", { value: "journal" }, _("systemd journal (datadog*)")));
        if (prev && [...sel.options].some(o => o.value === prev)) sel.value = prev;
    }

    function stopLogs() {
        if (state.logProc) {
            const p = state.logProc;
            state.logProc = null;
            p.close("cancelled");
        }
    }

    function renderLogs() {
        state.logRenderQueued = false;
        const pre = $("#log-out");
        const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
        const q = $("#log-filter").value.trim().toLowerCase();
        const lines = q ? state.logLines.filter(l => l.toLowerCase().includes(q)) : state.logLines;
        pre.textContent = lines.join("\n");
        if (atBottom) pre.scrollTop = pre.scrollHeight;
    }

    function queueLogRender() {
        if (state.logRenderQueued) return;
        state.logRenderQueued = true;
        window.requestAnimationFrame(renderLogs);
    }

    function startLogs() {
        stopLogs();
        const src = $("#log-source").value;
        if (!src) return;
        const n = $("#log-lines").value;
        const follow = $("#log-follow").checked;
        const args = src === "journal"
            ? ["journalctl", "--no-pager", "-o", "short-iso", "-n", n, "-u", "datadog*"].concat(follow ? ["-f"] : [])
            : ["tail", "-n", n].concat(follow ? ["-F"] : [], ["--", src]);

        state.logLines = [];
        $("#log-out").textContent = _("Loading…");
        let partial = "";
        const proc = cockpit.spawn(args, { superuser: "try", err: "out" });
        state.logProc = proc;
        proc.stream(data => {
            if (state.logProc !== proc) return;
            const parts = (partial + data).split("\n");
            partial = parts.pop();
            Array.prototype.push.apply(state.logLines, parts);
            if (state.logLines.length > LOG_MAX_LINES) state.logLines.splice(0, state.logLines.length - LOG_MAX_LINES);
            queueLogRender();
        });
        proc.then(() => {
            if (state.logProc !== proc) return;
            if (partial) state.logLines.push(partial);
            if (!state.logLines.length) state.logLines.push(_("(empty)"));
            queueLogRender();
        }).catch(ex => {
            if (state.logProc !== proc) return;
            state.logLines.push("— " + (ex.message || ex) + " —");
            queueLogRender();
        });
    }

    async function loadLogs() {
        if (!state.installed) return;
        await loadLogSources();
        startLogs();
    }

    /* ------------------------------------------------------------------ *
     * Troubleshooting
     * ------------------------------------------------------------------ */

    async function runCommand() {
        const cmd = $("#cmd-select").value;
        const out = $("#cmd-out");
        const btn = $("#cmd-run");
        btn.disabled = true;
        out.textContent = cockpit.format(_("Running datadog-agent $0…"), cmd);
        const r = await capture(agent([cmd]));
        out.textContent = (r.out || r.message).trim() || _("No output");
        out.classList.toggle("dd-text-bad", !r.ok);
        btn.disabled = false;
    }

    async function sendFlare(ev) {
        ev.preventDefault();
        const caseId = $("#flare-case").value.trim();
        const email = $("#flare-email").value.trim();
        if (caseId && !/^\d+$/.test(caseId)) { toast(_("Case ID must be a number"), "warning"); return }
        if (!/^[^\s@]+@[^\s@]+$/.test(email)) { toast(_("Enter a valid email"), "warning"); return }
        const ok = await confirmDialog({
            title: _("Send flare to Datadog?"),
            body: _("Agent logs and configuration (secrets scrubbed) will be uploaded to Datadog Support."),
            action: _("Send"),
        });
        if (!ok) return;
        const out = $("#flare-out");
        out.hidden = false;
        out.textContent = _("Collecting and sending flare…");
        const args = ["flare"].concat(caseId ? [caseId] : [], ["--email", email, "--send"]);
        const r = await capture(agent(args, { superuser: "require" }));
        out.textContent = (r.out || r.message).trim();
        out.classList.toggle("dd-text-bad", !r.ok);
        if (r.ok) toast(_("Flare sent"), "success");
    }

    /* ------------------------------------------------------------------ *
     * Routing and wiring
     * ------------------------------------------------------------------ */

    const loaders = {
        overview: loadOverview,
        config: () => loadConfig(false),
        integrations: loadIntegrations,
        logs: loadLogs,
        troubleshoot: () => {},
    };

    function route() {
        const p = cockpit.location.path[0];
        const tab = TABS.includes(p) ? p : "overview";
        state.tab = tab;
        $$(".dd-tab").forEach(b => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
        const missing = !state.installed && tab !== "overview";
        $("#not-installed-msg").hidden = !missing;
        $$(".dd-panel").forEach(p => { p.hidden = missing || p.id !== "panel-" + tab });
        if (tab !== "logs") stopLogs();
        if (!missing) Promise.resolve(loaders[tab]()).catch(err => fail(_("Error"), err));
    }

    function bindUI() {
        $$(".dd-tab").forEach(b => b.addEventListener("click", () => cockpit.location.go([b.dataset.tab])));
        $("#goto-overview").addEventListener("click", e => { e.preventDefault(); cockpit.location.go(["overview"]) });

        // site selectors
        [$("#install-site"), $("#q-site")].forEach(sel => SITES.forEach(([v, l]) => sel.append(h("option", { value: v }, l))));
        $("#install-site").addEventListener("change", renderInstall);
        $("#install-recheck").addEventListener("click", async () => { await detect(); route() });

        // overview
        $("#services-refresh").addEventListener("click", () => refreshOverview(true));
        $("#health-refresh").addEventListener("click", refreshHealth);
        $("#restart-banner-btn").addEventListener("click", () => unitAction(MAIN_UNIT, "restart"));
        $("#restart-banner-dismiss").addEventListener("click", () => showRestartBanner(false));

        // config
        $("#cfg-text").addEventListener("input", () => setDirty(true));
        $("#cfg-reload").addEventListener("click", () => loadConfig(true));
        $("#cfg-validate").addEventListener("click", async () => {
            const v = await validateYaml($("#cfg-text").value);
            if (v.skipped) toast(_("Validator not available (embedded Python not found)"), "warning");
            else if (v.ok) toast(_("YAML is valid"), "success");
            else toast(_("Invalid YAML"), "danger", v.message);
        });
        $("#cfg-save").addEventListener("click", () => saveConfig($("#cfg-text").value));
        $("#quick-form").addEventListener("submit", e => {
            e.preventDefault();
            saveConfig(applyQuickForm());
        });
        $("#q-api-reveal").addEventListener("click", () => {
            const i = $("#q-api-key");
            const show = i.type === "password";
            i.type = show ? "text" : "password";
            $("#q-api-reveal").textContent = show ? _("Hide") : _("Show");
        });

        // integrations
        $("#int-filter").addEventListener("input", renderIntegrations);
        $("#int-state").addEventListener("change", renderIntegrations);
        $("#int-refresh").addEventListener("click", loadIntegrations);

        // logs
        $("#log-source").addEventListener("change", startLogs);
        $("#log-lines").addEventListener("change", startLogs);
        $("#log-follow").addEventListener("change", startLogs);
        $("#log-filter").addEventListener("input", queueLogRender);

        // troubleshooting
        $("#cmd-run").addEventListener("click", runCommand);
        $("#cmd-copy").addEventListener("click", () => {
            navigator.clipboard.writeText($("#cmd-out").textContent)
                .then(() => toast(_("Copied"), "success"))
                .catch(() => toast(_("Copy failed"), "warning"));
        });
        $("#flare-form").addEventListener("submit", sendFlare);

        // theme
        window.addEventListener("storage", e => { if (e.key === "shell:style") applyTheme() });
        window.addEventListener("cockpit-style", applyTheme);
        if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener("change", applyTheme);

        window.addEventListener("beforeunload", stopLogs);

        // keep the overview fresh while visible
        state.pollTimer = window.setInterval(() => {
            if (state.tab === "overview" && state.installed && !document.hidden) refreshOverview(false);
        }, 5000);
    }

    // Exposed for unit tests of the YAML helpers (no effect inside Cockpit).
    window.__ddYaml = { yamlGet, yamlGetList, yamlSet };

    applyTheme();
    document.addEventListener("DOMContentLoaded", () => {
        bindUI();
        const perm = cockpit.permission({ admin: true });
        const syncPerm = () => { state.admin = perm.allowed === true; updateAdmin() };
        perm.addEventListener("changed", syncPerm);
        syncPerm();

        cockpit.addEventListener("locationchanged", route);
        cockpit.transport.wait(async () => {
            await detect();
            document.body.classList.remove("dd-loading");
            route();
        });
    });
}());
