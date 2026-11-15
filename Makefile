PACKAGE  = cockpit-datadog
VERSION  = 1.0.0
PKGDIR   = datadog
PREFIX  ?= /usr
DESTDIR ?=
FILES    = src/manifest.json src/index.html src/datadog.js src/datadog.css
TARBALL  = $(PACKAGE)-$(VERSION).tar.gz

all:
	@echo "Targets: install, uninstall, devel-install, devel-uninstall, dist, rpm, test"

install:
	install -d $(DESTDIR)$(PREFIX)/share/cockpit/$(PKGDIR)
	install -m 0644 $(FILES) $(DESTDIR)$(PREFIX)/share/cockpit/$(PKGDIR)/

uninstall:
	rm -rf $(DESTDIR)$(PREFIX)/share/cockpit/$(PKGDIR)

# Symlink into your home so edits show up after a browser reload (no cockpit restart needed).
devel-install:
	mkdir -p $(HOME)/.local/share/cockpit
	ln -sfn $(CURDIR)/src $(HOME)/.local/share/cockpit/$(PKGDIR)

devel-uninstall:
	rm -f $(HOME)/.local/share/cockpit/$(PKGDIR)

dist:
	tar --transform 's,^,$(PACKAGE)-$(VERSION)/,' -czf $(TARBALL) Makefile $(PACKAGE).spec README.md LICENSE src test

rpm: dist
	rpmbuild -ta $(TARBALL) --define "_topdir $(CURDIR)/rpmbuild"
	@find rpmbuild/RPMS -name "*.rpm"

test:
	node test/yaml.test.js

clean:
	rm -rf rpmbuild $(TARBALL)

.PHONY: all install uninstall devel-install devel-uninstall dist rpm test clean
