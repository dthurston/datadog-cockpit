Name:           cockpit-datadog
Version:        1.0.0
Release:        1%{?dist}
Summary:        Cockpit module for managing the Datadog Agent
License:        MIT
URL:            https://docs.datadoghq.com/agent/supported_platforms/linux/
Source0:        %{name}-%{version}.tar.gz
BuildArch:      noarch

Requires:       cockpit-bridge >= 300
Requires:       cockpit-system
# The module still loads without the agent (it shows install instructions),
# so datadog-agent is only a weak dependency.
Recommends:     datadog-agent

%description
A Cockpit module that manages a package-installed Datadog Agent on RHEL:
start, stop and restart the agent services, edit datadog.yaml and integration
configs in conf.d, view agent logs, run agent diagnostics and send flares.

%prep
%setup -q

%build
# Nothing to build: plain HTML/JS/CSS.

%install
make install DESTDIR=%{buildroot} PREFIX=%{_prefix}

%files
%license LICENSE
%doc README.md
%dir %{_datadir}/cockpit/datadog
%{_datadir}/cockpit/datadog/*

%changelog
* Sun Nov 15 2026 cockpit-datadog maintainers - 1.0.0-1
- Initial release
