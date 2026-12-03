# Hosting plan

Written in plain words with the BUS 4498 Agent Builder Kit. Our AI assistant turns it into a GitHub Pages website and a Supabase backend, following `runtime/hosting-rules.md`. Where this plan and our task specifications disagree, this plan wins.

## Our project

- GitHub repository: https://github.com/akhilsatti47/BUS4498_Team_Build
- Our agent’s folder: `our_team_agent` (our plans are in `our_team_agent/runtime/`)
- Supabase project: https://uamorxhlthpqcynrdxrd.supabase.co
- Owner of the repository and the Supabase project: Akhil
- Teammate: Purajit, a collaborator on GitHub and a Developer in the Supabase organization
- We say “I’m working on it” and “pushed” in: Our Group Chat.. One of us works at a time.

## What our agent does

BetBrief validates an NFL matchup research request, gathers relevant team statistics, injury reports, odds, and weather from approved public sources, and drafts a sourced report that highlights conflicting information and uncertainty. A human reviews the report before it is delivered; BetBrief does not place bets.

## Our tasks

Use the tasks in our task specifications: `our_team_agent/agent/workflow-of-tasks.md` and `our_team_agent/agent/task-specs/`.

## Who can see or change what

Requesters can view their own requests and delivered reports. The assigned human reviewer can access a request’s evidence and draft, authorize another research pass, close overdue requests, and approve or release a report. The only site roles are requester and reviewer; there is no separate coordinator role. Research tools read approved public sources only and cannot access betting accounts or place bets.

## External tools and applications

| # | Tool or application | What the agent uses it for | What it does with it | Most sensitive data it touches | How it connects |
|---|---|---|---|---|---|
| 1 | weather.gov API | Reads public forecasts for the confirmed game location and time | Makes read-only HTTPS requests | Public | No key |
| 2 | The Odds API | Reads NFL odds for the requested market and US region, including sportsbook and update time | Makes read-only HTTPS requests and saves each response for reuse; stay within the free plan’s 500-credit monthly allowance; no paid usage | Public odds; API key | API key stored only in Supabase Secrets |
| 3 | Sleeper API | Reads NFL player injury statuses | Reads the full NFL players list at most once per day and saves the snapshot for reuse | Public player status data | No key |
| 4 | nflverse data on GitHub | Reads published NFL team and player statistics files | Reads and saves the selected release/file with its source and update information | Public | No key |
| 5 | Anthropic Claude API | Drafts a sourced report from the saved evidence and reviewer lessons | Uses Claude Haiku 4.5 through the Messages API; no web browsing or external tools; maximum 10 drafts per day | Request details, public evidence, and reviewer lessons; API key | `ANTHROPIC_API_KEY` stored only in Supabase Secrets; use the team's existing Anthropic credits |

The code may request URLs only from the approved source URL allowlist in `runtime/permissions-plan.md`, including validating each redirect before following it.

## Files people upload

None.
