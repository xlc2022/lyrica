// Principle 6: turning a network switch off never leaves a command with the access it took away without saying so.
import { useCallback, useRef, useState } from "react";
import type { CommandsRunning, HttpError, NetworkAccess } from "./api.ts";
import { ranFor } from "./CommandOutput.tsx";
import { Dialog } from "./ui.tsx";

const KEPT: Record<NetworkAccess, string> = {
  internet: "Internet access", uploads: "upload access", mullvad: "Internet access without Mullvad",
  services: "access to local services", hosts: "access to removed hosts",
};

type Choice = "stop" | "keep";

/**
 * Sends a network change, and asks when it takes access from commands that are running (docs/ux.md, "Commands running
 * when a network switch goes off"). The first is the sender: `send` gets the user's choice the second time, and Cancel
 * sends nothing more. The second is the dialog, to render. `threadId`: the thread whose settings these are, whose own
 * commands need no thread name.
 */
export function useRunningCommands(threadId?: string): [(send: (running?: Choice) => Promise<void>) => Promise<void>, React.ReactNode] {
  const [asked, setAsked] = useState<{ found: CommandsRunning; answer: (c?: Choice) => void }>();
  const opener = useRef<Element>(null);
  const ask = useCallback(async (send: (running?: Choice) => Promise<void>) => {
    opener.current = document.activeElement;
    try { await send(); } catch (e) {
      const found = (e as HttpError).running;
      if (!found) throw e;
      const choice = await new Promise<Choice | undefined>((answer) => setAsked({ found, answer }));
      setAsked(undefined);
      try { if (choice) await send(choice); } finally {
        // The control was disabled while the change was on its way, so the browser can't give it the focus back itself.
        requestAnimationFrame(() => { if (opener.current instanceof HTMLElement) opener.current.focus(); });
      }
    }
  }, []);
  if (!asked) return [ask, null];
  const { found: { access, commands }, answer } = asked;
  const one = commands.length === 1;
  const kept = new Intl.ListFormat("en").format(access.map((a) => KEPT[a]));
  return [ask, (
    <Dialog labelledBy="running-commands" onCancel={() => answer()} onSubmit={() => answer("stop")}>
      <h2 id="running-commands">{one ? "Stop 1 running command?" : `Stop ${commands.length} running commands?`}</h2>
      <p>{one ? `The running command keeps ${kept} until it ends.` : `Running commands keep ${kept} until they end.`}</p>
      <ul className="stop-jobs">{commands.map((c) => {
        const facts = <span className="muted small"><span className="num">{ranFor(c)}</span>{c.threadId !== threadId && ` · in ${c.title || "New thread"}`}</span>;
        return <li key={`${c.threadId}/${c.id}`}><div>{c.name && <>{c.name} </>}{facts}</div><div className="mono muted" title={c.command}>{c.command}</div></li>;
      })}</ul>
      <div className="dlg-actions">
        <button type="button" autoFocus onClick={() => answer()}>Cancel</button>
        <button type="button" onClick={() => answer("keep")}>Keep running</button>
        <button type="submit" className="primary danger">Stop</button>
      </div>
    </Dialog>
  )];
}
