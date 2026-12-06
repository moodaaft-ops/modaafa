# Modaafa connector for Claude and ChatGPT

Remote MCP server: `https://ai.modaafa.com/api/mcp` (Streamable HTTP, stateless, JSON responses).
Public page: `https://ai.modaafa.com/claude`. Usage dashboard for operators: `/operations/connector`.

## Auth
OAuth 2.1 with dynamic client registration and PKCE S256 (public clients).
Metadata: `/.well-known/oauth-protected-resource/api/mcp` and `/.well-known/oauth-authorization-server`.
Consent: `/oauth/authorize` (links Google Ads in the same flow when the user has none).
Tokens: access 1 hour, refresh 60 days with rotation, stored as SHA-256 hashes (`mcp_oauth_*` tables).

## Tools
Read (free): list_accounts, select_account, accounts_overview, weekly_report, get_subscription, get_campaign_performance,
get_keyword_ideas, the Jarvis read tools (get_campaigns, get_search_terms, get_keywords, get_conversion_health, ...),
get_platform_history, read_playbook, get_latest_audit, run_audit (2 free per account), list_changes, list_applied_changes.
Write: start_subscription (checkout link only), dismiss_change, undo_change (always allowed),
prepare_change, plan_campaign, apply_change (subscription or trial).

All write tools carry MCP annotations; apply_change and undo_change are `destructiveHint: true`.
Every change runs validate-only, Modaafa guardrails, usage metering and stores an undo record.
New campaigns are built PAUSED; turning on is a second approval.

## Cards (MCP Apps)
One `ui://modaafa/card.html` resource (`text/html;profile=mcp-app`). Card tools: get_latest_audit, run_audit,
plan_campaign, accounts_overview, get_keyword_ideas, weekly_report, list_changes, get_campaign_performance.
Results carry `structuredContent: { view, data }`; hosts without MCP Apps get the same JSON as text.

## Directory submission checklist (owner submits)
- Name: مُضاعِف (Modaafa) · Category: marketing / advertising
- Short description: Manage Google Ads from the chat: audits, keyword research, new campaigns built paused, every change waits for approval.
- Server URL, OAuth: above. Privacy: `https://ai.modaafa.com/privacy`. Support: WhatsApp +966554235720.
- Reviewer test account: a Modaafa login with a linked test Google Ads account and an active trial, so prepare/apply can be tried.
- Example prompts: see `/claude`.

## ChatGPT
Same server. Developer mode: Settings, Apps, enable developer mode, create an app with the server URL.
ChatGPT's OAuth redirect is https, so registration accepts it. Store listing is a separate submission by the owner.
