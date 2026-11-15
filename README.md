# cockpit-datadog

A [Cockpit](https://cockpit-project.org/) module for managing the Datadog Agent on RHEL. It targets RHEL 10 and also works on RHEL 8 and 9.

It manages the agent as installed by the `datadog-agent` RPM, using the standard paths:

| What | Where |
|---|---|
| Main config | `/etc/datadog-agent/datadog.yaml` |
| Integrations | `/etc/datadog-agent/conf.d/<name>.d/` |
| Logs | `/var/log/datadog/*.log` and the systemd journal |
| CLI | `datadog-agent` (falls back to `/opt/datadog-agent/bin/agent/agent`) |
| Services | every `datadog*` systemd unit (`datadog-agent`, `-trace`, `-process`, `-security`, `-sysprobe`, …) |
| User | `dd-agent` |

## Features

- **Overview**: agent state, version, hostname, site and masked API key, plus agent health. Lists every Datadog systemd service with start, stop, restart and enable/disable at boot. Refreshes every 5 seconds.
- **Configuration**: a form for the common settings (API key, site, hostname, env, host tags, logs, APM, live processes) and a full `datadog.yaml` editor.
- **Integrations**: lists every `conf.d/*.d` folder by state (Enabled, Default, Disabled, Available, Autodiscovery). You can open any file, enable from `conf.yaml.example`, customize a `.default`, disable or re-enable, and run `datadog-agent check <name>` as `dd-agent`.
- **Logs**: live `tail -F` of each agent log file, or `journalctl -u 'datadog*'`, with a filter.
- **Troubleshooting**: runs `status`, `health`, `configcheck`, `diagnose`, `config`, `hostname` and `version`, and can send a flare to Datadog Support.
- If the agent is not installed, the Overview tab shows the official install command for the Datadog site you pick.

### How saves work

Every save:

1. Validates the YAML with the agent's embedded Python (`/opt/datadog-agent/embedded/bin/python3`). Invalid YAML is never written.
2. Writes a timestamped backup next to the file (`*.bak.YYYYMMDDHHMMSS`). The agent ignores these. Old backups are never pruned automatically.
3. Writes the file atomically with `cockpit.file().replace()` and checks that it did not change on disk since it was loaded.
4. Restores the file's original owner and mode. New files get `dd-agent:dd-agent 0640`. It then runs `restorecon` so the SELinux label stays correct.
5. Shows a banner prompting you to restart the agent.

The form changes only the lines for the keys it sets. Comments and the rest of `datadog.yaml` stay as they are.

### Permissions

Without administrative access, the module is read-only and shows a banner saying so. Use the **Administrative access** toggle in Cockpit's top bar to make changes. All privileged operations go through Cockpit's superuser channel (`superuser: "require"`).

## Install

### From source (on the RHEL host)

```bash
sudo dnf install -y cockpit
```

```bash
sudo systemctl enable --now cockpit.socket
```

```bash
sudo make install
```

Then open `https://<host>:9090` and look for **Datadog Agent** in the menu. Reload the page if Cockpit was already open.

### As an RPM

```bash
sudo dnf install -y rpm-build make
```

```bash
make rpm
```

```bash
sudo dnf install ./rpmbuild/RPMS/noarch/cockpit-datadog-1.0.0-1.*.noarch.rpm
```

### For development

```bash
make devel-install
```

This symlinks `src/` into `~/.local/share/cockpit/datadog`. Edit the files and reload the browser. Packages in your home directory are not cached. Remove the symlink with `make devel-uninstall`.

## Tests

The YAML editing helpers have unit tests that run in Node. They need no Cockpit:

```bash
make test
```

## Layout

```
src/manifest.json   Cockpit package manifest (menu entry "Datadog Agent")
src/index.html      Page markup (no inline scripts or styles; default Cockpit CSP)
src/datadog.js      All logic, on top of ../base1/cockpit.js
src/datadog.css     Styles; follows Cockpit's light/dark setting
test/               Node unit tests for the YAML helpers
```

## Notes

- Check that your RHEL release and architecture appear on Datadog's [supported platforms](https://docs.datadoghq.com/agent/supported_platforms/?tab=linux) list.
- The quick-settings form reads and writes these keys: `api_key`, `site`, `hostname`, `env`, `tags`, `logs_enabled`, `apm_config.enabled` and `process_config.process_collection.enabled`. Edit anything else in the raw editor.
- A flare uploads data to Datadog. The module always asks for confirmation before it sends one.
