import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useCurrentWorkspace, useSession } from "../lib/session.ts";
import { SETUP_STEPS, useSetupStatus, type SetupStep, type SetupStatus } from "../lib/setup.ts";
import { btn } from "../components/ui.ts";
import { SlackSettings } from "./settings/SlackSettings.tsx";
import { EmailSettings } from "./settings/EmailSettings.tsx";
import { Members } from "./settings/Members.tsx";
import { SlaSetup } from "./SlaSetup.tsx";

const TITLE: Record<SetupStep, string> = { slack: "Connect Slack", email: "Connect email", team: "Invite your team", sla: "Set business hours and SLAs" };
const HINT: Record<SetupStep, string> = {
  slack: "Customer channels and a triage channel",
  email: "Forward your support address",
  team: "Agents and free collaborators",
  sla: "Response targets from a template",
};

function stateText(s: SetupStatus[SetupStep]): string {
  if (!s) return "";
  if (s.done) return "Done";
  return s.available ? "Not done yet" : "Not available on this server yet";
}

/**
 * Onboarding steps 2–5 (UX S11, T-309, T-403b-2): connect Slack, connect email, invite the team, business hours and SLAs — right after the workspace is
 * created, and from the Overview checklist. Each step is the same panel as in Settings (one implementation), and its
 * state comes from the API. Every step can be skipped; nothing here is required to use Tickzy.
 */
export function Setup() {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const wsId = current?.workspace_id ?? null;
  const isAdmin = current?.role === "admin";
  const status = useSetupStatus(wsId, isAdmin);
  const search = useSearch({ strict: false }) as { step?: SetupStep };
  const step: SetupStep = search.step && SETUP_STEPS.includes(search.step) ? search.step : "slack";
  const navigate = useNavigate();
  const index = SETUP_STEPS.indexOf(step);
  const go = (s: SetupStep) => void navigate({ to: "/setup", search: { step: s } });
  const next = SETUP_STEPS[index + 1];
  const prev = SETUP_STEPS[index - 1];

  if (current && !isAdmin) {
    return (
      <section className="flex max-w-2xl flex-col gap-3">
        <h1 className="m-0 text-2xl font-semibold tracking-tight">Set up {current.name}</h1>
        <p className="m-0 text-sm text-muted">Only admins can connect Slack and email, invite people or set SLAs. Ask an admin of this workspace.</p>
        <Link to="/inbox" className={`${btn.secondary} ${btn.lg} self-start no-underline`}>Open inbox</Link>
      </section>
    );
  }

  return (
    <section aria-labelledby="setup-heading" className={`flex ${step === "sla" ? "max-w-6xl" : "max-w-4xl"} flex-col gap-5`}>
      <div className="flex flex-col gap-1">
        <h1 id="setup-heading" className="m-0 text-2xl font-semibold tracking-tight">Set up {current?.name ?? "your workspace"}</h1>
        <p className="m-0 text-sm text-muted">Connect the places your customers already reach you and set the response times you aim for. You can skip any step and change everything later in Settings.</p>
      </div>
      <nav aria-label="Setup steps">
        <ol className="m-0 grid list-none grid-cols-1 gap-2 p-0 sm:grid-cols-2 xl:grid-cols-4">
          {SETUP_STEPS.map((s, i) => {
            const st = status[s];
            const active = s === step;
            return (
              <li key={s}>
                <Link to="/setup" search={{ step: s }} aria-current={active ? "page" : undefined}
                  className={`flex h-full items-start gap-3 rounded-xl border p-3 no-underline ${active ? "border-fg/40 bg-surface" : "border-line hover:bg-surface-2"}`}>
                  <span aria-hidden="true" className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[13px] font-semibold ${st?.done ? "border border-success text-success" : "bg-surface-2 text-fg"}`}>
                    {st?.done ? "✓" : i + 1}
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <span className="text-[14px] font-semibold text-fg">{TITLE[s]}</span>
                    <span className="text-[12px] text-muted">{HINT[s]}</span>
                    {st && <span className={`text-[12px] font-semibold ${st.done ? "text-success" : "text-muted"}`}>{stateText(st)}</span>}
                  </span>
                </Link>
              </li>
            );
          })}
        </ol>
      </nav>
      <div className="min-w-0">
        {step === "slack" && <SlackSettings returnTo="setup" />}
        {step === "email" && <EmailSettings />}
        {step === "team" && <Members />}
        {step === "sla" && <SlaSetup wsId={wsId} />}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
        {prev && <button type="button" className={`${btn.ghost} ${btn.lg}`} onClick={() => go(prev)}>Back</button>}
        <span className="flex-1" />
        {next ? (
          <button type="button" className={`${btn.primary} ${btn.lg}`} onClick={() => go(next)}>
            {status[step]?.done ? `Next: ${TITLE[next]}` : `Skip for now: ${TITLE[next]}`}
          </button>
        ) : (
          <Link to="/" className={`${btn.primary} ${btn.lg} no-underline`}>Finish setup</Link>
        )}
      </div>
    </section>
  );
}
