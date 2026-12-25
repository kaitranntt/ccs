# Provider Integration Flows

CCS routes profiles through direct target configuration or CLIProxy. This
document describes the durable flow and trust boundaries. Mutable provider
capabilities are linked to their source registries.

## Sources of truth

| Detail | Authoritative source |
| --- | --- |
| Canonical provider IDs, aliases, auth-flow type, callback ports, refresh ownership | [`src/cliproxy/provider-capabilities.ts`](../../src/cliproxy/provider-capabilities.ts) |
| Original vs Plus backend restrictions | [`src/cliproxy/types/provider-types.ts`](../../src/cliproxy/types/provider-types.ts) |
| Provider/backend enforcement | [`src/cliproxy/services/variant-service.ts`](../../src/cliproxy/services/variant-service.ts) |
| Remote proxy precedence and fallback | [`src/cliproxy/proxy/proxy-config-resolver.ts`](../../src/cliproxy/proxy/proxy-config-resolver.ts) |
| Provider capability regression tests | [`src/cliproxy/__tests__/provider-capabilities.test.ts`](../../src/cliproxy/__tests__/provider-capabilities.test.ts) |

Do not copy provider inventories, callback ports, or quota-supported lists into
this document. They change independently of the architecture.

## Route selection

```text
Resolved profile
    |
    +-- account profile
    |      └── target-native authenticated context
    |
    +-- settings/API profile
    |      └── direct or compatible upstream URL and credential environment
    |
    └-- CLIProxy provider
           |
           +-- reachable configured remote proxy
           |
           └-- local proxy, when selected or fallback is allowed
                    |
                    └── original or Plus backend
```

The provider route is resolved before the target adapter prepares credentials.
This keeps provider selection independent from whether Claude Code, Droid, or
Codex receives the route.

## Local CLIProxy

CCS manages the local binary, generated configuration, auth files, lifecycle,
and provider-specific launch environment.

The local backend contract is:

- `original` is the default upstream CLIProxy backend;
- `plus` is an explicit opt-in community-maintained distribution;
- providers declared Plus-only fail clearly on the original backend; and
- CCS does not silently downgrade a configured Plus backend.

The management-panel repository is generated to match the selected backend
unless the user supplies the supported override.

Local target traffic uses a provider-compatible endpoint and an internal
credential. CLIProxy owns upstream OAuth token use and request translation
according to the selected provider.

### Claude Code context hints on Codex routes

The [model catalog](../../src/cliproxy/model-catalog.ts) declares both the
backend context window and whether a model supports Claude Code's `[1m]`
launch hint. A numeric `contextWindow` alone does not enable `--1m`.
GPT-6.1 Sol supports the explicit `ccs codex --1m` opt-in; smaller Codex
models remain subject to their own catalog capability checks.

The [launch environment builder](../../src/cliproxy/executor/env-resolver.ts)
must keep `[1m]` on the model passed to Claude Code, including when the
Codex reasoning proxy is unavailable and effort aliases are normalized for
direct CLIProxy routing. The hint describes the harness context window;
it is not an upstream model name. Without the opt-in, the standard 200K
launch window remains in effect for GPT-6.1 Sol.

## Remote CLIProxy

Remote mode delegates proxy lifecycle and stored authentication to another
CLIProxy installation.

```text
CLI flags and environment
          |
          v
CCS proxy configuration
          |
          v
Reachability check
    +-----+-----+
    |           |
reachable   unreachable
    |           |
 remote     remote-only? ---- yes ---> fail
                |
                no
                |
         fallback enabled? -- no ----> fail
                |
               yes
                |
             local proxy
```

Configuration precedence and accepted environment names are implemented in
[`proxy-config-resolver.ts`](../../src/cliproxy/proxy/proxy-config-resolver.ts).
The stable behavioral contract is:

- CLI flags override other sources where supported;
- environment can select a remote host;
- configuration supplies persistent remote settings;
- HTTPS and HTTP defaults remain protocol-aware;
- `--remote-only` disables local fallback; and
- an unreachable remote proxy falls back only when fallback is enabled.

A remote proxy is a separate trust boundary. Its operator can receive provider
traffic and owns its stored OAuth state. Use TLS and authentication appropriate
to that boundary.

## Authentication

CCS asks the selected CLIProxy backend to start the provider's supported auth
flow. The provider registry identifies whether that is an authorization-code
flow, device-code flow, browser polling flow, or currently unsupported account
linking.

```text
Select canonical provider
        |
Validate backend and auth-start support
        |
Start backend-owned auth flow
        |
User completes provider interaction
        |
Backend writes provider auth file
        |
CCS reconciles account identity and readiness
        |
Launch through provider route
```

Provider tokens live under the configured CLIProxy auth directory. Documentation
and examples must use neutral account labels; raw email addresses, token
filenames, access tokens, and refresh tokens are not architecture data.

Some providers can produce more than one account with the same display email. CCS keeps runtime identity tied to the exact registered auth file rather than collapsing accounts by display text. Dashboard account cards and selectors show the saved nickname first, falling back to email or account ID when it is absent or blank. Email and variant details remain secondary for disambiguation; privacy mode also masks nicknames and suppresses sensitive hover titles. Nicknames are presentation metadata and never replace action IDs, token filenames, or registry keys. Compact monitor cards give the nickname its own wrapping row; badges and controls remain separate so workspace hashes cannot displace the saved label.

The dashboard's [visual grouping model](../../ui/src/lib/account-visual-groups.ts) retains each variant's nickname when Codex records share an email. A shared group nickname is used only when every member has the same nickname; otherwise the group keeps its email heading and the [flow card](../../ui/src/components/account/flow-viz/account-card.tsx) lists the individual nicknames with their underlying identities. Grouping and quota lookup behavior remain tied to the original account records.

## API-key profiles

API-key profiles store string-valued environment under the CCS profile
settings file.

```text
Create or edit API profile
        |
Write CCS-owned <profile>.settings.json
        |
Resolve direct/native vs compatible proxy-style auth
        |
Target adapter prepares credentials
        |
Spawn target
```

Native Anthropic profiles use `ANTHROPIC_API_KEY` without forcing a proxy base
URL. Compatible providers typically use `ANTHROPIC_BASE_URL` and
`ANTHROPIC_AUTH_TOKEN`. The profile writer owns that distinction; callers
should not infer it from documentation examples.

Normal launches do not write `~/.claude/settings.json`. Users who want shared
Claude settings must select the explicit `ccs persist` workflow.

## Legacy GLMT compatibility

`glmt` is a compatibility input, not a current provider architecture. Existing
legacy settings are normalized to the direct GLM path before normal
settings-profile dispatch. Internal GLMT transformer modules can remain in use
by other compatibility surfaces without making GLMT a supported standalone
runtime.

New configuration should use current API profile commands and provider names.

## Quota and account-pool flow

Quota support is provider-specific and intentionally sourced from
[`provider-capabilities.ts`](../../src/cliproxy/provider-capabilities.ts).

The stable pool contract is:

1. Reconcile registered accounts with live auth files.
2. Exclude manually paused accounts from rotation.
3. Fetch quota only for providers with an implemented quota fetcher.
4. Distinguish an exhausted account from a provider-wide or transient failure.
5. When a healthy fallback exists, CCS can create a temporary quota pause for
   an exhausted account.
6. Persist the cooldown so later launches observe the same state.
7. Auto-resume only pauses created by CCS quota management; never override a
   user's manual pause.

Claude account health and rotation use only known account-wide 5-hour and weekly windows. Model-specific limits remain independent display rows, and missing general limits remain unknown. See [Claude quota scope](../claude-scoped-quotas.md) for normalization and cache compatibility.

Routing strategy remains an explicit user choice. CCS must not infer
round-robin or fill-first from account count, plan tier, or quota state.

## Image analysis

For profiles that need managed vision support, CCS prepares the image-analysis
route before launch:

```text
Resolve profile and provider
        |
Resolve supported provider backend
        |
Provision managed MCP/runtime configuration
        |
Target invokes ImageAnalysis
        |
CCS sends provider-scoped request
        |
Return text result
```

The managed route must not expose its internal credential in logs or user
settings. If managed preparation, authentication, or proxy readiness is
unavailable, CCS falls back to compatible native behavior where possible
instead of failing the entire target launch.

Provider-specific vision mappings are implementation data and should be read
from the image-analysis routing services and tests.

## Session and observability boundary

Execution paths can record non-secret metadata such as profile identity,
profile type, canonical provider, target type, timestamps, duration, and
numeric process exit status. Logs must not contain provider tokens, API keys,
raw auth payloads, or personal account identifiers.

Textual CCS log codes and numeric child-process exit statuses are different
contracts. See [Logging Contract](../logging-contract.md).

### Terminal restore

For interactive Claude launches through the native, settings and CLIProxy
launchers, CCS recognizes OSC 7577 on terminals such as Rex and kept Herdr
Core terminals. The bundled `ccs-resume` plugin sends the active SessionStart
UUID to the parent over a per-launch pipe. CCS removes the terminal token
before spawning helpers and signs a command using the resolved profile,
launch directory, explicit `--target claude` and `--resume <id>`.
The plugin must be allowed to run. If the hook never fires, CCS cannot register the session.

CCS preserves explicit model, effort, agent, fallback model, permission mode,
verbosity, Chrome and slash-command switches. The explicit
`--dangerously-skip-permissions` and `--allow-dangerously-skip-permissions`
flags survive a restart. Launch without those flags for normal permission
checks. CCS preserves simple tool lists such as `--disallowedTools Bash Write`
and `--tools ""`. If a tool rule contains a command or path, or the launch
specifies custom settings, setting sources or MCP configuration, CCS skips
registration so the session cannot restart with fewer restrictions.
Prompts, credentials, arbitrary settings and earlier session selectors
are excluded. A normal exit clears the record. Hangup and termination leave
it available for recovery.

## Invariants

- Canonical provider identity is registry-driven.
- Provider aliases normalize before execution.
- Backend restrictions are validated before starting local auth or routing.
- Remote-only mode never starts a local fallback.
- Persistent environment values are strings.
- Account display text is not a unique runtime identity.
- Manual pauses are never auto-resumed by quota management.
- Provider credentials never appear in architecture examples.

## Related documentation

- [System Architecture](./index.md)
- [Target Adapters](./target-adapters.md)
- [Logging Contract](../logging-contract.md)
- [Codebase Summary](../codebase-summary.md)
- [Code Standards](../code-standards.md)
