// Unlock, login, and the signed-in shell.
import { useCallback, useEffect, useRef, useState } from "react";
import { get, post, whenAuthLost, type LoginResponse, type State } from "./api.ts";
import { agentName, setAgentName } from "./name.ts";
import { go, useRoute } from "./route.ts";
import { Setup } from "./Setup.tsx";
import { Shell } from "./Shell.tsx";
import { ErrorText, Toast, useAction } from "./ui.tsx";

export function App() {
  const [state, setState] = useState<State>();
  const [unreachable, setUnreachable] = useState("");
  // One line about what just happened to the session, such as another user signed out.
  const [notice, setNotice] = useState("");
  const route = useRoute();
  const pushLanding = location.pathname === "/notifications";
  useEffect(() => {
    if (!pushLanding || !state || state.locked) return;
    const user = state.users[0];
    if (user) {
      const oldURL = location.href;
      history.replaceState(null, "", `/#/u/${encodeURIComponent(user.id)}/notifications`);
      dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
    }
  }, [pushLanding, state]);

  // The build this page came with, and whether someone's pages show. After an update the page loads again as soon as a
  // login or unlock is done, when nothing typed is on it: this page's own code no longer matches lyricad's.
  const mine = useRef<string>(undefined);
  const inside = useRef(false);
  const take = useCallback((s: State) => {
    if (s.build) {
      mine.current ??= s.build;
      if (s.build !== mine.current && !inside.current) return location.reload();
    }
    inside.current = !s.locked && !s.setup && s.users.length > 0;
    setAgentName(s.name); setState(s); setUnreachable("");
  }, []);
  const refresh = useCallback(() => {
    get<State>("/api/state").then(take, (e: Error) => setUnreachable(e.message));
  }, [take]);
  useEffect(() => { refresh(); whenAuthLost(refresh); }, [refresh]);
  // Setting up: the page stays until its Done step, though lyricad is unlocked and signed in from Create on.
  const [setup, setSetup] = useState<{ userId?: string }>();
  useEffect(() => { if (state?.setup) setSetup((s) => s ?? {}); }, [state?.setup]);

  const toast = notice && <Toast text={notice} onClose={() => setNotice("")} />;
  if (!state) return <Gate title={agentName()}>{unreachable ? <ErrorText error={unreachable} /> : <p className="muted">Connecting…</p>}</Gate>;
  if (setup) {
    return <Setup userId={setup.userId} onCreated={(r) => { setSetup({ userId: r.user.id }); refresh(); }}
      onDone={() => { const userId = setup.userId; setSetup(undefined); if (userId) go({ page: "home", userId }); }} />;
  }
  if (state.locked) return <Unlock onDone={take} />;
  const user = state.users.find((x) => "userId" in route && x.id === route.userId) ?? state.users[0];
  if (!user || route.page === "login") {
    return (
      <>
        <Login canCancel={state.users.length > 0} onDone={(r) => {
          if (r.replaced) setNotice("Signed out the previous user on this browser.");
          refresh();
          // Logged out while a page was open (a restart, an update): that page stays, unless it was another user's.
          if (pushLanding) go({ page: "notifications", userId: r.user.id });
          else if (route.page === "login" || !("userId" in route) || route.userId !== r.user.id) go({ page: "home", userId: r.user.id });
        }} />
        {toast}
      </>
    );
  }
  return (
    <>
      <Shell key={`${user.id}:${state.name}`} user={user} users={state.users} route={route} build={{ version: state.version ?? "", build: state.build ?? "" }}
        onAuthChange={(text) => { if (text) setNotice(text); refresh(); }} refreshState={refresh} />
      {toast}
    </>
  );
}

export function Gate({ title, children, wide }: { title: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <main className="gate">
      <div className={wide ? "gate-card wide" : "gate-card"}>
        <h1>{title}</h1>
        {children}
      </div>
    </main>
  );
}

function Unlock({ onDone }: { onDone: (s: State) => void }) {
  const [passphrase, setPassphrase] = useState("");
  const [run, busy, error] = useAction();
  return (
    <Gate title={`Unlock ${agentName()}`}>
      <p className="muted">{agentName()} is locked. Passphrase required.</p>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); run(() => post<State>("/api/unlock", { passphrase }).then(onDone)); }}>
        <label className="field"><span>Passphrase</span>
          <input type="password" autoComplete="off" autoFocus value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
        </label>
        <ErrorText error={error} />
        <button className="primary" disabled={busy || !passphrase}>Unlock</button>
      </form>
    </Gate>
  );
}

function Login({ canCancel, onDone }: { canCancel: boolean; onDone: (r: LoginResponse) => void }) {
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [run, busy, error] = useAction();
  return (
    <Gate title={canCancel ? "Log in as another user" : "Log in"}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); run(() => post<LoginResponse>("/api/login", { login, password }).then(onDone)); }}>
        <label className="field"><span>Login name</span>
          <input autoComplete="username" autoCapitalize="none" autoFocus value={login} onChange={(e) => setLogin(e.target.value)} />
        </label>
        <label className="field"><span>Password</span>
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <ErrorText error={error} />
        <button className="primary" disabled={busy || !login || !password}>Log in</button>
        {canCancel && <p className="muted small">Signs out every other user of this browser, except linked personas.</p>}
        {canCancel && <a className="link" href="#/">Cancel</a>}
      </form>
    </Gate>
  );
}
