# Changelog

## [0.13.3](https://github.com/yorch/crewplane/compare/v0.13.2...v0.13.3) (2026-12-31)


### Bug Fixes

* keep refusing undrained harness switches and four smaller review bugs ([#65](https://github.com/yorch/crewplane/issues/65)) ([498efa5](https://github.com/yorch/crewplane/commit/498efa5584f3ee83fc02223a20ef701db160c374))

## [0.13.2](https://github.com/yorch/crewplane/compare/v0.13.1...v0.13.2) (2026-12-31)


### Bug Fixes

* forward lower-case proxy variables to agents and keep model names that only resemble credentials ([#63](https://github.com/yorch/crewplane/issues/63)) ([9880ebb](https://github.com/yorch/crewplane/commit/9880ebb83c3e26f911a1a704326d558fa2c92b21))

## [0.13.1](https://github.com/yorch/crewplane/compare/v0.13.0...v0.13.1) (2026-12-24)


### Bug Fixes

* **dashboard:** repair the search panel in Safari's engine and the brightness switch ([#59](https://github.com/yorch/crewplane/issues/59)) ([c55100f](https://github.com/yorch/crewplane/commit/c55100fc067b47ce909617b6efa03500c9d2a964))

## [0.13.0](https://github.com/yorch/crewplane/compare/v0.12.0...v0.13.0) (2026-12-24)


### Features

* **dashboard:** redesign the dashboard, with switchable themes ([#55](https://github.com/yorch/crewplane/issues/55)) ([aae0606](https://github.com/yorch/crewplane/commit/aae0606c0d0893905f4f5437ce392eba5e8ec67c))

## [0.12.0](https://github.com/yorch/crewplane/compare/v0.11.1...v0.12.0) (2026-12-23)


### Features

* keep a readable history of approvals and denials ([#54](https://github.com/yorch/crewplane/issues/54)) ([8690951](https://github.com/yorch/crewplane/commit/8690951f09795484c501058a48c57fb9854d5c7e))
* show lasting cost totals per agent and model, with a CSV export ([#56](https://github.com/yorch/crewplane/issues/56)) ([0ef2564](https://github.com/yorch/crewplane/commit/0ef256470c00a831478ff2b54797d1949107f0e5))

## [0.11.1](https://github.com/yorch/crewplane/compare/v0.11.0...v0.11.1) (2026-12-23)


### Bug Fixes

* tell the truth about running agents, decisions and totals; guide each next step ([#52](https://github.com/yorch/crewplane/issues/52)) ([1f21b6a](https://github.com/yorch/crewplane/commit/1f21b6aec8725c6d86daeac62ee515538277f7c4))

## [0.11.0](https://github.com/yorch/crewplane/compare/v0.10.0...v0.11.0) (2026-12-23)


### Features

* **supervisor:** keep a failed run's error output in a private log ([#48](https://github.com/yorch/crewplane/issues/48)) ([db014ed](https://github.com/yorch/crewplane/commit/db014edfe43d848d060390905203dd488a9fdc18))


### Bug Fixes

* **dashboard:** say what is cut, cancelled, not allowed or limited ([#47](https://github.com/yorch/crewplane/issues/47)) ([b8a4658](https://github.com/yorch/crewplane/commit/b8a4658ccae57b20b1fdee58cdda1f5c600f18c5))
* harden recovery, controls and the dashboard after a full review; split the large modules ([#51](https://github.com/yorch/crewplane/issues/51)) ([7110678](https://github.com/yorch/crewplane/commit/711067817a2f0cd3c261a22eed5bd661b4661307))
* harden the supervisor, CLI and dashboard after a full source review ([#44](https://github.com/yorch/crewplane/issues/44)) ([97f1bb5](https://github.com/yorch/crewplane/commit/97f1bb50e7c3c0884aab48c4e61c9abfdf2629f1))
* keep operators in control without a board, a supervisor or a readable state ([#46](https://github.com/yorch/crewplane/issues/46)) ([8832fa8](https://github.com/yorch/crewplane/commit/8832fa8b07df26bd4a34811c4dabefbee835bc2a))
* name setup mistakes, and show operators what to do next ([#49](https://github.com/yorch/crewplane/issues/49)) ([ee93c32](https://github.com/yorch/crewplane/commit/ee93c328c4503e7f0ead32358ad0de0e43e3c5fd))
* say what went wrong, what is waiting and what changed ([#50](https://github.com/yorch/crewplane/issues/50)) ([1b0bf19](https://github.com/yorch/crewplane/commit/1b0bf19463c9f552fb406cbb109c9e5bccc3ab04))

## [0.10.0](https://github.com/yorch/crewplane/compare/v0.9.0...v0.10.0) (2026-11-28)


### Features

* **dashboard:** bound the snapshot's messages and page older ones ([#42](https://github.com/yorch/crewplane/issues/42)) ([a6d6415](https://github.com/yorch/crewplane/commit/a6d6415635de4dff3ad2ba7692aa311be7b0fd9c))
* **dashboard:** keep and page a longer control history and count evidence exactly ([#40](https://github.com/yorch/crewplane/issues/40)) ([df9a692](https://github.com/yorch/crewplane/commit/df9a692fceff8b6c7a1091007d396d5463095c44))
* **setup:** arrow-key wizard menus, accurate start hint and a real-terminal test ([#41](https://github.com/yorch/crewplane/issues/41)) ([b9b98b1](https://github.com/yorch/crewplane/commit/b9b98b1f5c494557a91be3416bae105247942b42))
* **setup:** clearer guided wizard, deduplicated notes and maxParallel warning ([#37](https://github.com/yorch/crewplane/issues/37)) ([45bfb00](https://github.com/yorch/crewplane/commit/45bfb00246190982180b671deca4eb359fad5022))


### Bug Fixes

* **dashboard:** meet the 44px touch target on every control and test it app-wide ([#39](https://github.com/yorch/crewplane/issues/39)) ([3125846](https://github.com/yorch/crewplane/commit/3125846715d2fb19533099f3b6f50405ebed6869))

## [0.9.0](https://github.com/yorch/crewplane/compare/v0.8.0...v0.9.0) (2026-11-27)


### Features

* **dashboard:** command palette, shortcuts, themes, alerts, graph scale and run tools ([#34](https://github.com/yorch/crewplane/issues/34)) ([8adaf28](https://github.com/yorch/crewplane/commit/8adaf283328e2c927c6698e51c6eaf5ff5acbdc9))
* **dashboard:** live updates over SSE and read APIs for config, control log and usage ([#31](https://github.com/yorch/crewplane/issues/31)) ([390ddf2](https://github.com/yorch/crewplane/commit/390ddf2e1ea3e0d2f75fff9f573908674d39691f))
* **dashboard:** operator controls for resume, retry, resolve, nudge and stop ([#32](https://github.com/yorch/crewplane/issues/32)) ([cbd2905](https://github.com/yorch/crewplane/commit/cbd2905468d16c8e0d0e20daee0861a707c0c8dd))
* **dashboard:** setup, usage, evidence and audit views ([#33](https://github.com/yorch/crewplane/issues/33)) ([d2d82d3](https://github.com/yorch/crewplane/commit/d2d82d3c6b2d5a7c6a0274eb418bbd481d956c45))

## [0.8.0](https://github.com/yorch/crewplane/compare/v0.7.0...v0.8.0) (2026-11-26)


### ⚠ BREAKING CHANGES

* **doctor:** apply the binary-safety check and add real-terminal setup tests ([#29](https://github.com/yorch/crewplane/issues/29))

### Features

* **doctor:** apply the binary-safety check and add real-terminal setup tests ([#29](https://github.com/yorch/crewplane/issues/29)) ([cccbe1a](https://github.com/yorch/crewplane/commit/cccbe1a9be434fbea329c14f622f1267a4f1d499))
* **setup:** guided setup command with wizard and templates ([#27](https://github.com/yorch/crewplane/issues/27)) ([85629aa](https://github.com/yorch/crewplane/commit/85629aa5264cdd794f04daa8a6b9443a355b1615))

## [0.7.0](https://github.com/yorch/crewplane/compare/v0.6.1...v0.7.0) (2026-11-26)


### ⚠ BREAKING CHANGES

* **security:** move the supervisor control plane to a private per-user directory ([#24](https://github.com/yorch/crewplane/issues/24))

### Features

* **dashboard:** accessibility, touch and clarity polish ([#21](https://github.com/yorch/crewplane/issues/21)) ([e05c547](https://github.com/yorch/crewplane/commit/e05c54788d1252f3fadb9d30157ce9e6feeedc48))
* **doctor:** probe harness binaries and exit non-zero on problems ([#20](https://github.com/yorch/crewplane/issues/20)) ([b28765e](https://github.com/yorch/crewplane/commit/b28765ea9520a03df34bd7aa8b137001eaf16cc1))
* **security:** Ed25519 release signatures for self-update and installer ([#23](https://github.com/yorch/crewplane/issues/23)) ([8634752](https://github.com/yorch/crewplane/commit/86347529734c035c2619f451b8833a5c168df284))
* **security:** move the supervisor control plane to a private per-user directory ([#24](https://github.com/yorch/crewplane/issues/24)) ([25751b1](https://github.com/yorch/crewplane/commit/25751b1d8fed6876901388f3165233f0610d36c5))


### Bug Fixes

* **security:** require a per-launch session for dashboard data reads ([#19](https://github.com/yorch/crewplane/issues/19)) ([7e49440](https://github.com/yorch/crewplane/commit/7e4944065283837d27bbd5e8e323531d6747fcc5))
* **watch:** wait for a half-written young lock instead of declaring it corrupt ([#25](https://github.com/yorch/crewplane/issues/25)) ([9f25112](https://github.com/yorch/crewplane/commit/9f25112d62fea4622695bb358a91319b7ca12958))

## [0.6.1](https://github.com/yorch/crewplane/compare/v0.6.0...v0.6.1) (2026-11-25)


### Bug Fixes

* multi-aspect review fixes (bugs, security, UX, CI) ([#16](https://github.com/yorch/crewplane/issues/16)) ([0fdca82](https://github.com/yorch/crewplane/commit/0fdca82a32bc0761f1f2d4f4ce76225a47716de9))
* **security:** give harness children an allowlisted environment ([#18](https://github.com/yorch/crewplane/issues/18)) ([04ffa99](https://github.com/yorch/crewplane/commit/04ffa999801f4b67f362a9467e25e63840d64d50))

## [0.6.0](https://github.com/yorch/crewplane/compare/v0.5.1...v0.6.0) (2026-11-10)


### Features

* **dashboard:** report instance-wide holds on every lane ([3c8434e](https://github.com/yorch/crewplane/commit/3c8434e19e1548dab8c3d2a8cc9664c47ff3afa4))
* **update:** keep replaced releases so pins survive self-update ([#13](https://github.com/yorch/crewplane/issues/13)) ([10d9a20](https://github.com/yorch/crewplane/commit/10d9a20f5356ddb0ca49a072cf005ce772acc3fa))


### Bug Fixes

* **cli:** print the control grammar the parser accepts ([519fc9b](https://github.com/yorch/crewplane/commit/519fc9b463f020794dd0a41f09d6207173f3de31))
* **docs:** restore a green main for 0.5.1 ([7bb79f2](https://github.com/yorch/crewplane/commit/7bb79f247b79d39af49e9f4d939886495b13e09f))
* **docs:** stop the pin example from breaking every release PR ([60c5156](https://github.com/yorch/crewplane/commit/60c515628248fb5df98bfdcbfd4ff4254aeaca94))

## [0.5.1](https://github.com/yorch/crewplane/compare/v0.5.0...v0.5.1) (2026-11-09)


### Bug Fixes

* **control:** warn when a live supervisor may ignore a queued verb ([5b60184](https://github.com/yorch/crewplane/commit/5b60184d2759736d0d78e195987bd5fec1f3ab4e))
* **docs:** keep pin examples on the released version ([092874f](https://github.com/yorch/crewplane/commit/092874fe4b4d1969224aa1c88f61e312befccd2d))

## [0.5.0](https://github.com/yorch/crewplane/compare/v0.4.0...v0.5.0) (2026-11-09)


### Features

* **control:** bind commands to observed state ([ab3d8e7](https://github.com/yorch/crewplane/commit/ab3d8e73d521746d56617e896518c7902f97ebd7))
* **control:** bind commands to observed state ([d65da0b](https://github.com/yorch/crewplane/commit/d65da0ba1389e8fa36b0aabef19972050911bb5a))
* **control:** expose instance hold, cancel and hard stop ([998bda7](https://github.com/yorch/crewplane/commit/998bda78712a567ee9a7eba6676f00d4911d373d))
* **dashboard:** opt-in hold and cancel controls (S7) ([#5](https://github.com/yorch/crewplane/issues/5)) ([d13f23b](https://github.com/yorch/crewplane/commit/d13f23bba69befd56a34d64ee77f3f090090585d))
* **policy:** explain release pin mismatches and add pin command ([#6](https://github.com/yorch/crewplane/issues/6)) ([4b78ad4](https://github.com/yorch/crewplane/commit/4b78ad40f8940aea0c8cf02b5d5a359f72454180))
* **release:** report progress while installing ([3387e3f](https://github.com/yorch/crewplane/commit/3387e3f9889bbd7e27b59e57c7f5a04d2b78faeb))


### Bug Fixes

* **control:** close S3-S6 adversarial findings ([bdc47f8](https://github.com/yorch/crewplane/commit/bdc47f8b8f1c47e202b78503e95192dafc1697e9))
* **control:** enforce instance holds and revision binding ([5769132](https://github.com/yorch/crewplane/commit/5769132f50555f381c9cb475c57d6b66caa8badd))

## [0.4.0](https://github.com/yorch/crewplane/compare/v0.3.0...v0.4.0) (2026-11-09)


### Features

* **policy:** add lane guidance, isolation and budgets ([0f8e20a](https://github.com/yorch/crewplane/commit/0f8e20a2a83d8b0faa50dc9e92d2abdf2ae9262b))

## [0.3.0](https://github.com/yorch/crewplane/compare/v0.2.0...v0.3.0) (2026-11-09)


### Features

* **cli:** add verified self-update and background update checks ([adc5340](https://github.com/yorch/crewplane/commit/adc53408e70d1a3ad8cd06e006188e308a9c263f))
* **harness:** add Claude Code and OpenCode adapters ([957319a](https://github.com/yorch/crewplane/commit/957319a3eb21fe0174319c10c4bcf522d87f8657))
* **project:** enforce native version pins and compose agent prompts ([03fc877](https://github.com/yorch/crewplane/commit/03fc87710bcf5b6cbcfd7913fa8af11fff7f5e52))
* **release:** harden the installer and cover self-update end to end ([9bfb669](https://github.com/yorch/crewplane/commit/9bfb6699688bd23771845aaf9d1b14fc05001666))


### Bug Fixes

* **cli:** harden self-update against adversarial review ([f46359b](https://github.com/yorch/crewplane/commit/f46359b747c255d601cb5e70c58ab6aa0c99e6c6))
* **cli:** report invalid JSON input clearly ([656e09a](https://github.com/yorch/crewplane/commit/656e09a8e60dd7f1888bea911f8c7f5d971f102c))
* **release:** repair installer argument loop and signal handling ([27e8446](https://github.com/yorch/crewplane/commit/27e8446d7f48c3b30c6a25975f8c8d9722c2d16c))

## [0.2.0](https://github.com/yorch/crewplane/compare/v0.1.0...v0.2.0) (2026-11-08)


### Features

* **dashboard:** redesign operations views and navigation ([e5dbf3a](https://github.com/yorch/crewplane/commit/e5dbf3a6fc36f4ac4fe86c646d0eaa08c68ee08d))
* extract portable orchestration engine and embedded dashboard ([b44221e](https://github.com/yorch/crewplane/commit/b44221ef13cfd0cc996112a35ff8338ca64a3ff7))
* **release:** add curl installer with checksum verification ([b84c283](https://github.com/yorch/crewplane/commit/b84c283370890de85accbd1ee1049d95164561eb))
* **release:** add one-command release script and tag-triggered workflow ([2c3db99](https://github.com/yorch/crewplane/commit/2c3db996326e54f1941215316a3359fc01a287bd))
* **site:** add GitHub Pages website with landing page and generated docs ([7ed4d99](https://github.com/yorch/crewplane/commit/7ed4d9942492139a476a0ced3246459744fb60e4))


### Bug Fixes

* **config:** isolate Git context and declare reviewer roles ([7c716c6](https://github.com/yorch/crewplane/commit/7c716c6731b4edf59049b349c8e367c448d99314))
* **coordination:** align claim eligibility and close peer triage threads ([91ea7df](https://github.com/yorch/crewplane/commit/91ea7df01b7415f6e70c57620cc1ea8ff156ba18))
* **coordination:** normalize shared stores and refresh lock fixtures ([511defd](https://github.com/yorch/crewplane/commit/511defd2e536a02fce4ea389fa9eaa4afc32a443))
* **coordination:** verify primary integration before accepting work ([d568bd4](https://github.com/yorch/crewplane/commit/d568bd4e18c27ee29a2736412eeebaef7d0e92d7))
* **dashboard:** isolate graph faults and report complete usage ([0e692f7](https://github.com/yorch/crewplane/commit/0e692f7f4807479d2b306538a17822536111be04))
* **orchestration:** close checkpoint and native recovery gaps ([ad8e86a](https://github.com/yorch/crewplane/commit/ad8e86a58933321104d66b65ee51426af8b91c70))
* **orchestration:** preserve ownership and route revision-safe recovery ([829b415](https://github.com/yorch/crewplane/commit/829b415fa0e9e3794247603f24857fccc61fafd5))
* **storage:** make JSON publication directory durable ([563d9f9](https://github.com/yorch/crewplane/commit/563d9f96f58d358a7af36c7efcf5513abdf20bfa))
* **storage:** persist directory ancestry and expose retained ownership ([44a7f03](https://github.com/yorch/crewplane/commit/44a7f03b62371ed5be9d994485f68470a99a955b))
* **storage:** serialize evidence and traces across processes ([5feef53](https://github.com/yorch/crewplane/commit/5feef537c3e9be9e3387cfe3f198be64c73bf821))
