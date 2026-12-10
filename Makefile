export PATH := $(HOME)/.cargo/bin:$(PATH)

.PHONY: test test-rust test-js test-install-script test-e2e e2e-layer test-e2e-headed test-e2e-firefox flake-gate parity test-spikes test-oracle perf vendor vendor-check build xpi xpi-trusted amo-lint clean

E2E_DEPS := build xpi xpi-trusted
# product identity (product.json, rewritten by tools/rename.mjs)
ID := $(shell node -p "require('./product.json').id")
N ?= 20
HEADED_TESTS ?= tests/e2e/window.test.mjs tests/e2e/tabs.test.mjs tests/e2e/security.test.mjs tests/e2e/background_tab.test.mjs

test: test-rust test-js test-e2e test-spikes

test-rust:
	cargo fmt --check
	cargo test --locked
	cargo clippy --locked --all-targets -- -D warnings

test-js:
	node --test tests/js

# install.sh end to end against a local release dir laid out from the release build; CI runs it per OS in release.yml
test-install-script:
	cargo build --release --locked
	sh tests/install_script.sh

build:
	cargo build

xpi:
	rm -f dist/$(ID).xpi
	mkdir -p dist
	cd extension && zip -qrX ../dist/$(ID).xpi .

# extension/ + the extension-experiment/ overlay (L1a, INPUT.md §5); never uploaded to AMO
xpi-trusted:
	node extension-experiment/build.mjs dist/$(ID)-trusted.xpi

# pinned addons-linter from a vendored npm under .tools/ (ARCHITECTURE.md §7.9); full report in dist/amo-lint.json
amo-lint: xpi
	tools/amo-lint.sh dist/$(ID).xpi

test-e2e: $(E2E_DEPS)
	@$(MAKE) --no-print-directory e2e-layer

# the harness self-test runs alone first: node --test runs files in parallel, so a broken harness must abort before the rest;
# perf runs alone last, so its 5k-element reads neither skew nor are skewed by the timing asserts of the other suites
e2e-layer:
	node --test tests/e2e/harness.test.mjs
	node --test $(filter-out tests/e2e/harness.test.mjs tests/e2e/perf.test.mjs,$(wildcard tests/e2e/*.test.mjs))
	node --test tests/e2e/perf.test.mjs

# TEST-PLAN.md §4.5: optional, needs a nested compositor (kwin_wayland or weston), skips with a reason otherwise
test-e2e-headed: $(E2E_DEPS)
	tools/e2e-headed.sh $(HEADED_TESTS)

# MILESTONES.md M5 flake gate: the e2e layer N times in a row, stops at the first failure; summary in tests/e2e/out/flake-gate.md
flake-gate: $(E2E_DEPS)
	tools/flake-gate.sh $(N)

# runs the e2e suite under the recording preload and writes tests/e2e/out/parity.md
parity: $(E2E_DEPS)
	node tools/parity.mjs

# M0 spikes are their own run so feature e2e stays fast to iterate; make test still includes them (docs/SPIKES.md)
test-spikes: build xpi
	node --test tests/e2e/spikes/*.test.mjs

# MILESTONES M6: the e2e layer on the pinned stock Firefox release (tools/fetch-firefox.mjs)
# the && matters: an env-assignment prefix ignores a failed substitution, and the harness would fall back to FireDragon
test-e2e-firefox: $(E2E_DEPS)
	ff="$$(node tools/fetch-firefox.mjs)" && GILLIE_FIREFOX="$$ff" $(MAKE) --no-print-directory e2e-layer

perf: build xpi
	node --test tests/e2e/perf.test.mjs

# separate browser run with Marionette (TEST-PLAN.md §4.4); not part of make test
test-oracle: build xpi
	node --test tests/e2e/oracle.mjs

# vendor and vendor-check download the pinned upstream files, so they stay out of make test (tests/js/vendor.test.mjs checks offline)
vendor:
	node tools/vendor.mjs

vendor-check:
	node tools/vendor.mjs --check

clean:
	cargo clean
	rm -rf dist .tools

# AMO flavor and submission (docs/AMO.md)
.PHONY: xpi-amo amo-lint-amo amo-repro sign-unlisted source-zip

xpi-amo:
	node extension-amo/build.mjs dist/$(ID)-amo.xpi

# fails on any warning not in the reviewed list that docs/AMO.md section 3 explains
amo-lint-amo: xpi-amo
	tools/amo-lint.sh dist/$(ID)-amo.xpi dist/amo-lint-amo.json tools/amo-lint/expected-amo.txt

source-zip:
	node extension-amo/build.mjs --source dist/$(ID)-amo-source.zip

# the uploaded xpi must be what the uploaded source archive rebuilds
amo-repro: xpi-amo source-zip
	node extension-amo/build.mjs --check-repro dist/$(ID)-amo.xpi dist/$(ID)-amo-source.zip

# needs AMO_JWT_ISSUER and AMO_JWT_SECRET in the environment; refuses before any download or upload without them
sign-unlisted:
	extension-amo/sign.sh --check-env
	@$(MAKE) --no-print-directory amo-repro
	extension-amo/sign.sh dist/$(ID)-amo.xpi dist/$(ID)-amo-source.zip
